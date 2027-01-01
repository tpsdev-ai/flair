#!/usr/bin/env node
import { Command } from "commander";
import { typedPort } from "./lib/typed-port.js";
import nacl from "tweetnacl";
import { load as parseYaml } from "js-yaml";
import * as render from "./render.js";
import {
  existsSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  openSync,
  closeSync,
  chmodSync,
  renameSync,
  cpSync,
  rmSync,
  mkdtempSync,
  readdirSync,
  statSync,
  lstatSync,
  fstatSync,
  fchmodSync,
  realpathSync,
  unlinkSync,
  chownSync,
  constants as fsConstants,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve, sep, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, execFileSync, spawnSync, execSync } from "node:child_process";
import { createConnection } from "node:net";
import { createRequire } from "node:module";
import { createHash, randomUUID, randomBytes } from "node:crypto";
import { createTar } from "./lib/tar-limits.js";
// flair#901 — tar listings/extracts type their entry callbacks against
// node-tar's own export so an upstream property rename fails compilation.
import { deploy as deployToFabric, validateOptions as validateDeployOptions, buildTargetUrl as buildDeployUrl, resolveDeployPublicUrl } from "./deploy.js";
import {
  COMPONENT_ENV_FILENAME,
  PUBLIC_URL_KEY,
  assertNoSecretKeysAdded,
  describePublicUrlFinding,
  planComponentEnv,
  readEnvValue,
} from "./component-env.js";
import { fabricUpgrade } from "./fabric-upgrade.js";
import {
  describeStampOutstanding,
  EMBEDDING_STAMP_ID,
  resolveCurrentModelId,
} from "./stamp-outstanding.js";
import { checkVersion, formatVersionNudge, primeVersionCheckCache, probeInstanceVersion, FLAIR_PKG_NAME } from "./version-check.js";
import {
  readInstalledHarperVersion,
  fetchDeclaredHarperVersion,
  writeEngineVersionStamp,
  checkEngineVersionBackwards,
  UPGRADE_SNAPSHOT_ROOT,
} from "./engine-version.js";
import { checkServerHandshake, formatHandshakeNudge, invalidateHandshakeCache } from "./version-handshake.js";
import { probeInstance, type ProbeResult } from "./probe.js";
import {
  sweepFleet,
  renderFleetSweepTable,
  fleetSweepShouldAbort,
  type FleetSweepResult,
} from "./fleet-verify.js";
import { markStale, sortOldestVersionFirst, type FleetPresenceRow } from "./fleet-presence.js";
import { detectClients, renderWiringSummary, wireClaudeCode, wireCodex, wireGemini, wireCursor, wireAntigravity, wirePi, clientConfigPath, codexConfigHasFlairSection, type ClientId } from "./install/clients.js";
import { flairCliVersion, clearFlairCliVersionCache, mcpServerSpec, unpinnedSpecWarning } from "./lib/mcp-spec.js";
import { harperPortValue } from "./lib/harper-port-value.js";
import { flairConfigPath, flairDataDir } from "./lib/flair-paths.js";
import { encodeRecordId } from "./lib/record-id-path.js";
import { invalidAgentIdMessage, isValidAgentId } from "./lib/agent-id-rule.js";
import { storedAgentKindRefusal } from "./lib/principal-kind.js";
import { agentHomeEndpoint, decideProbedPairIdentity, readHttpInstanceIdentity, resolveTargetInstanceId, resolveTargetInstanceIdentity, stampAgentHome, type ProbedPairIdentity } from "./lib/agent-home.js";
import { IncompleteInstancePairError, proveLocalInstancePair, type LocalInstancePairProof } from "./lib/local-instance-pair.js";
import { decideHttpListenerOwner, formatHttpListenerOwnerMessage, HTTP_READINESS_DIAL, HttpListenerOwnershipError, type ExpectedHttpOwnerPid, type ListenerDial } from "./lib/http-listener-owner.js";
import {
  httpBind,
  httpCorsAccessList,
  preserveHttpPortValue,
  preserveSecurePort,
  qualifySecureBindValue,
  DEFAULT_HTTP_BIND_HOST,
  type HarperHttpBind,
} from "./lib/http-bind.js";
import {
  readClientMcpBlock,
  effectiveFlairUrl,
  checkClaudeMdBootstrap,
  detectWiredFlairMcp,
  inspectSessionStartHook,
  upgradeSessionStartHookCommand,
  fixClaudeMdBootstrap,
  fixSessionStartHook,
  applyOrReportClaudeMdBootstrap,
  applyOrReportSessionStartHook,
  resolveWireFlairUrl,
  planAgentIterations,
  fixCommandAgentHint,
  isNodeKeyId,
  partitionKeyIds,
  resolveFixAgentId,
  describeAgentGateFinding,
  embeddingsSkipRemedy,
  classifyKeyFile,
  resolveCollisionSafeName,
  pruneDateStamp,
  PRUNED_DIR_NAME,
  checkContinuityCaptureHooks,
  fixContinuityCaptureHooks,
  type AgentGateState,
  type SemanticSkipReason,
} from "./doctor-client.js";
import {
  checkGlobalBinOnPath,
  cliBootPathWarning,
  resolveNpmGlobalPrefix,
} from "./install/global-bin-path.js";
import {
  repinSessionStartHook,
  hookSettingsPath,
  resolveHookAgentId,
} from "./hook-install.js";
import {
  ApiHttpError,
  ApiRequestOutcomeUnknown,
  isConnectPhaseFailure,
  readSecretFileSecure,
  readAdminPassFileSecure,
  defaultAdminPassPath,
  defaultKeysDir,
  resolveLocalAdminPass,
  envAdminPass,
  addAdminPassOptions,
  DEFAULT_ADMIN_USER,
  resolveAdminUser,
  resolveKeyPath,
  buildEd25519Auth,
  authFetch,
  KeyLoadError,
  isLocalBase,
  authedRequest,
  adminPassSource,
  type AgentSigner,
  type RequestDeadlineSource,
} from "./lib/auth-resolve.js";
import { instanceOpsFetcher } from "./lib/instance-credential-send.js";
import { forgetCommandInstanceGuards, InstanceGuardRefusal, isLoopbackHostname } from "./lib/guarded-instance-fetch.js";
import {
  resolveSigningIdentity,
  emitSigningIdentityDebug,
  type ResolvedSigningIdentity,
  type SigningIdentitySource,
} from "./lib/signing-identity.js";
import { AgentKeyPathRefusal, agentKeyPath, agentPubKeyPath } from "./lib/key-dir.js";
import { validateSnapshotArchive, extractSnapshotSafely } from "./lib/safe-snapshot-extract.js";
import { entityFormatHint, parseEntitiesCsv } from "./lib/entity-vocab-cli.js";
import { escapeXml, unescapeXml } from "./lib/xml-escape.js";
import { buildInitLaunchdEnvironment } from "./lib/init-launch-auth.js";
import {
  assessLaunchdManagement,
  verifyLaunchdManagement,
  checkLaunchdPlistBeforeLoad,
  diagnoseLaunchdPlistPaths,
  isDetached,
  pickInstancePid,
  plistCarriesInlineAdminPassword,
  readLaunchctlJobState,
  readPlistProgramRefs,
  renderDetachedWarning,
  LAUNCHCTL_QUERY_TIMEOUT_MS,
  type LaunchctlLister,
  type LaunchdManagement,
  type ManagedStartConfirmation,
} from "./lib/launchd-management.js";
import {
  classifyPlist,
  planLaunchdRepair,
  mapRepairThrow,
  decideAdoptStop,
  verifyAdoptServingWithWait,
  awaitLaunchdJobServing,
  judgeLaunchdJobServing,
  domainPreflightRefusal,
  type AdminPassAvailability,
  type LaunchdRepairResult,
  type RepairPlan,
} from "./lib/launchd-repair.js";
import {
  assessLaunchdLoadability,
  bootoutCommand,
  describeLoadabilityProblem,
  ensureLaunchdJobAbsent,
  firstLaunchdJobNotProvenAbsent,
  isLaunchdValidationRefusal,
  launchdJobPresence,
  launchdGuiDomain,
  loadabilityAllowsAttempt,
  loadabilityRemedy,
  loadLaunchdJob,
  LaunchdValidationRefusal,
  renderStartLaunchdFailed,
  renderStartLaunchdUnavailable,
  renderStartLaunchdUnloadUncertain,
  renderStartLaunchdValidationBlocked,
  renderStartLaunchdValidationRefused,
  DIRECT_PROCESS_GUARD_NOTE,
  DOMAIN_PROBE_TIMEOUT_MS,
  RUN_AT_LOAD_NOTE,
  type DomainProbeRunner,
  type LaunchdLoadability,
} from "./lib/launchd-domain-preflight.js";
import {
  assessTreeDivergence,
  linuxUnitProbe,
  mainPidFromShow,
  proveServingTree,
  systemdUnitStateFromShow,
  type LocalPidEvidence,
  type ServingTree,
  type SystemdManager,
  type SystemdUnitManagerState,
  type TreeAssessment,
} from "./lib/tree-divergence.js";
import { planPlistRuntimeRepoint, type PlistOwnership, type RepointDeps, type RepointTargets } from "./lib/service-repoint.js";
import { applyRepointPlan, repointSystemdUserUnit, restartOnLinux, type LinuxRestartDeps, type MainServiceRepointResult } from "./lib/service-repoint-apply.js";
// Aliased: this file also declares its own FileSnapshot (flair#2040's raw-bytes
// snapshot for byte-exact restores); this is atomic-write's regular-file snapshot.
import { snapshotRegularFile, type AtomicWriteHooks, type FileSnapshot as AtomicFileSnapshot } from "./lib/atomic-write.js";
import { homebrewOptAlias, preferVersionManagerAlias } from "./lib/node-alias-path.js";
import { stabilizeMqttNetworkKeyOrder } from "./lib/stabilize-mqtt-network.js";
import { MQTT_DISABLED_CONFIG } from "./lib/mqtt-config.js";
import { MANAGED_HARPER_CONFIG } from "./lib/harper-managed-config.js";
import { FABRIC_OPS_PORT, resolveOpsUrlFromTarget } from "./lib/ops-url.js";
import { detectOpsApiAllInterfacesBind } from "./lib/ops-api-bind.js";
import {
  applyUpgradeHookConsent,
  catalogIssueDelta,
  DOCTOR_CHECK_IDS,
  renderCatalogDoctorLines,
  renderVerifiedSummary,
  runDoctorChecks,
  type DoctorRun,
} from "./lib/doctor-run.js";
import { ownedPinRefreshShouldReport, refreshOwnedPins, staleSessionStartHookPins } from "./lib/owned-pins.js";
import { classifyInstalledVersion, shouldPrintUpgradeLine, upgradeStatusSuffix, type UpgradeStatus } from "./lib/upgrade-status.js";
import {
  classifyDaemonState,
  verifyIdentity,
  isHarperProcessCommandLine,
  sidecarStartAgrees,
  parseSidecarJson,
  classifyHealthProbe,
  classifyPortOwner,
  classifyInstanceMatch,
  shouldAdoptMissingSidecar,
  classifySidecarStaleness,
  shouldRemoveSidecarAfterStop,
  livenessFromKillError,
  parseProcStatState,
  isExitedState,
  parseNullSeparatedEnviron,
  extractRootPath,
  type DaemonEvidence,
  type PidLiveness,
  type HealthResult,
  type PidfileRead,
  type SidecarRead,
  type PortOwnerResult,
  type InstanceMatch,
} from "./lib/daemon-liveness.js";
import { readProcessStartSecondMs, readProcessStartTimeMs } from "./lib/process-start-time.js";
import { dataDirFault, publishDaemonSidecar, reportUnrecordedStart, type DaemonSidecarPublication } from "./lib/daemon-sidecar.js";
import { readBoundedRegularFile } from "./lib/bounded-regular-file.js";
import { parsePidFileValue, PIDFILE_MAX_BYTES } from "./lib/pidfile-value.js";
import { readInitListenerRootPath } from "./lib/init-listener-environ.js";
import {
  listenerFromLookup,
  occupiedListenerAuthFailure,
  stableAnsweredHolder,
  type OccupiedHarperListener,
  type OccupiedListenerLookup,
  type OperationsPortAttribution,
} from "./lib/init-occupied-listener.js";
import {
  bindCli as bindFederationCli,
  register as registerFederation,
  signRequestBody,
  parseTokenFromFile,
  runFederationSyncOnce,
  persistLocalPeerLastSyncAt,
  runFederationWatch,
  federationStatusUrlSetting,
  describeFederationStatusFetchFailed,
  isFederationStatusConnectFailure,
  rewriteFederationStatusFetchFailed,
  isFederationStatusAuthFailure,
  isFederationStatusAuthRemedy,
} from "./commands/federation.js";
import {
  describeFederationPairHubAccessError,
  describeFederationPairLocalAccessError,
  rewriteFederationPairHubAccessError,
  rewriteFederationPairLocalAccessError,
} from "./lib/federation-pair-access.js";
import {
  bindCli as bindMemoryCli,
  register as registerMemory,
  categorizeForHygiene,
  HYGIENE_TEST_CONTENT_PATTERNS,
} from "./commands/memory.js";
import {
  bindCli as bindSoulCli,
  register as registerSoul,
} from "./commands/soul.js";
import {
  bindCli as bindRemCli,
  exitUnknownOutcome,
  register as registerRem,
} from "./commands/rem.js";
import {
  bindCli as bindFleetCli,
  register as registerFleet,
} from "./commands/fleet.js";
import {
  bindCli as bindMcpCli,
  register as registerMcp,
} from "./commands/mcp.js";
import {
  bindCli as bindIdpCli,
  register as registerIdp,
} from "./commands/idp.js";
import {
  bindCli as bindHookCli,
  register as registerHook,
} from "./commands/hook.js";
import {
  bindCli as bindBridgeCli,
  register as registerBridge,
} from "./commands/bridge.js";
import {
  bindCli as bindKeysCli,
  register as registerKeys,
} from "./commands/keys.js";
import {
  bindCli as bindAgentCli,
  register as registerAgent,
} from "./commands/agent.js";
import {
  bindCli as bindSessionCli,
  register as registerSession,
} from "./commands/session.js";
import {
  bindCli as bindPrincipalCli,
  register as registerPrincipal,
  agentRecordIsAdmin,
} from "./commands/principal.js";
import {
  bindCli as bindPresenceCli,
  register as registerPresence,
  VALID_PRESENCE_ACTIVITIES,
  MAX_TASK_LENGTH,
} from "./commands/presence.js";
import {
  bindCli as bindRelationshipCli,
  register as registerRelationship,
} from "./commands/relationship.js";
import {
  bindCli as bindWorkspaceCli,
  register as registerWorkspace,
  MAX_WORKSPACE_FIELD_LENGTH,
} from "./commands/workspace.js";
import { flairConfigYamlCandidates, readPortFromYamlFile, resolveFlairConfigYaml } from "./lib/doctor-config-path.js";
import {
  decideHubReconcile,
  instanceWriteNotVerifiedMessage,
  multipleInstanceRowsMessage,
  PAIR_INITIATOR_ROLE,
  readInstanceRows,
  updateInstanceRole,
  verifyInstanceWrite,
  writeConfirmed,
  type OpsEndpoint,
} from "./lib/instance-identity-row.js";
import {
  collectFederationEnv,
  describeFederationDriverFinding,
  federationPeersConfigured,
  loadYamlDoc,
} from "./lib/doctor-federation-driver.js";
import { applyUpgradeMigrations, type UpgradeMigrationContext } from "./lib/upgrade-migrations.js";
import { formatPurgeReport, purgeFlairInstall, purgeHadFailures } from "./lib/uninstall-purge.js";
import {
  collectUpgradeExecPathWarning,
  defaultReadProcessCmdline,
  defaultReadProcessCwd,
  findFlairPackageDir,
  readFlairPackageAt,
  resolveNpmGlobalFlairPackage,
  resolveServingFlairPackage,
} from "./lib/upgrade-exec-path.js";
import {
  applyPlainTreeUpgrade,
  decidePlainTreeRollback,
  discardPlainTreePrevious,
  findSystemdUnitsForTree,
  userSystemdDir,
  formatPlainTreeBanner,
  formatPlainTreePlan,
  formatPlainTreeScopeFooter,
  planPlainTreeUpgrade,
  resolvePlainTreeListingTarget,
  resolvePlainTreeTarget,
  restartSystemdUnits,
  restorePlainTreePrevious,
  type PlainTreeUpgradePlan,
} from "./lib/upgrade-plain-tree.js";

import {
  bindCli as bindOrgeventCli,
  register as registerOrgevent,
  MAX_ORGEVENT_DETAIL_LENGTH,
  MAX_ORGEVENT_SUMMARY_LENGTH,
  publishOrgEvent,
} from "./commands/orgevent.js";
import {
  bindCli as bindAttentionCli,
  register as registerAttention,
} from "./commands/attention.js";
import { registerHelp } from "./commands/help.js";
import {
  bindCli as bindBootstrapCli,
  register as registerBootstrap,
} from "./commands/bootstrap.js";
import {
  bindCli as bindTestCli,
  register as registerTest,
} from "./commands/test.js";
import {
  bindCli as bindReembedCli,
  register as registerReembed,
} from "./commands/reembed.js";
import {
  bindCli as bindDeployCli,
  register as registerDeploy,
} from "./commands/deploy.js";
import {
  bindCli as bindUninstallCli,
  register as registerUninstall,
} from "./commands/uninstall.js";
import {
  bindCli as bindMigrateHarnessMemoryCli,
  register as registerMigrateHarnessMemory,
} from "./commands/migrate-harness-memory.js";
import {
  bindCli as bindSearchCli,
  register as registerSearch,
} from "./commands/search.js";
import {
  bindCli as bindBackupCli,
  register as registerBackup,
} from "./commands/backup.js";
import {
  bindCli as bindRestoreCli,
  register as registerRestore,
} from "./commands/restore.js";
import {
  bindCli as bindBackupApprovalCli,
  register as registerBackupApproval,
} from "./commands/backup-approval.js";
import {
  bindCli as bindExportCli,
  register as registerExport,
} from "./commands/export.js";
import {
  bindCli as bindImportCli,
  register as registerImport,
} from "./commands/import.js";
import {
  register as registerInspect,
} from "./commands/inspect.js";
import {
  bindCli as bindInitCli,
  register as registerInit,
} from "./commands/init.js";
import {
  bindCli as bindStatusCli,
  register as registerStatus,
} from "./commands/status.js";
import {
  bindCli as bindUpgradeCli,
  register as registerUpgrade,
} from "./commands/upgrade.js";
import {
  bindCli as bindServiceCli,
  register as registerService,
} from "./commands/service.js";
import {
  bindCli as bindDoctorCli,
  register as registerDoctor,
} from "./commands/doctor.js";
import {
  bindCli as bindQualityCli,
  register as registerQuality,
} from "./commands/quality.js";
import {
  bindCli as bindGrantCli,
  register as registerGrant,
} from "./commands/grant.js";
import {
  bindIntegrityCli,
  register as registerIntegrity,
} from "./commands/integrity.js";
import { resolveHome } from "./lib/home.js";
import {
  FLAIR_AGENT_ROLE_NAME,
  FLAIR_AGENT_USERNAME,
  ensureFlairAgentRoleWith,
  ensureFlairAgentUserWith,
} from "./lib/flair-agent-role.js";

// Federation crypto helpers + private-visibility filter live with the
// federation command group (src/commands/federation.ts, flair#1620). Inlined
// there for the same packaging reason: src/ must not import resources/.

// ─── Secret detection helpers ────────────────────────

/**
 * Check if a value looks like a real secret/password/token.
 * Triggers warning when:
 *   - length >= 8
 *   - contains only alphanumerics and URL-safe punctuation (._-)
 *   - NOT a URL (doesn't contain ://)
 */
function isLikelyRealSecret(value: string): boolean {
  if (!value || value.length < 8) return false;
  if (value.includes("://")) return false; // exclude URLs
  // Match typical password/token format: alphanumerics + URL-safe punct
  const pattern = /^[A-Za-z0-9._-]+$/;
  return pattern.test(value);
}

/**
 * Determine if we should show an inline-secret warning.
 * 
 * @param optValue - The value from the command line option
 * @param fromEnv - Whether the value came from an environment variable (true = no warning)
 * @param secretFlagNames - Set of flag names that carry secrets
 * @param flagName - The flag being checked
 * @returns true if warning should be shown
 */
function shouldShowInlineSecretWarning(
  optValue: string | undefined,
  fromEnv: boolean,
  secretFlagNames: Set<string>,
  flagName: string
): boolean {
  // Skip if no value provided
  if (!optValue || optValue === "") return false;

  // Skip URLs (not secrets)
  if (flagName === "--target" || flagName === "--url") return false;

  // Only warn for secret-bearing flags
  if (!secretFlagNames.has(flagName)) return false;

  // Skip if value came from env (not argv)
  if (fromEnv) return false;

  // Check if value looks like a real secret
  if (!isLikelyRealSecret(optValue)) return false;

  return true;
}

// ─── Defaults ────────────────────────────────────────────────────────────────

const DEFAULT_PORT = 19926;
// DEFAULT_OPS_PORT and FABRIC_OPS_PORT live in src/lib/ops-url.ts with
// resolveOpsUrlFromTarget, shared with the deploy channel (src/deploy.ts).
// DEFAULT_ADMIN_USER + resolveAdminUser (flag > FLAIR_ADMIN_USER env > "admin")
// live in src/lib/auth-resolve.ts — imported above (flair#1345).
//
// Exported (flair#2568) so the test harness's readiness budget
// (HARPER_STARTUP_BUDGET_MS in test/helpers/harper-lifecycle.ts) can be pinned
// equal to the budget `flair init`'s TCP readiness check polls under.
export const STARTUP_TIMEOUT_MS = 60_000;
const ADOPT_STOP_TIMEOUT_MS = 60_000;
const HEALTH_POLL_INTERVAL_MS = 500;

// flair#670 — single-host default for the Harper ops API bind address.
// Loopback-only (+ the domain socket, always provisioned) shrinks the
// network-exposure surface: single-host installs don't need :9925 reachable
// from any interface but the box itself, so an accidentally-exposed port
// (misconfigured firewall/container networking) can't be reached remotely.
const DEFAULT_OPS_BIND_HOST = "127.0.0.1";

// readSecretFileSecure / readAdminPassFileSecure / defaultAdminPassPath /
// resolveLocalAdminPass / defaultKeysDir now live in src/lib/auth-resolve.ts
// (flair#747) — imported above, re-exported at the bottom of this file so
// the public CLI module surface is unchanged.

function defaultDataDir(): string {
  return flairDataDir();
}

// ─── launchd label (flair#693) ─────────────────────────────────────────────
// A bare "ai.tpsdev.flair" label is global to the current macOS user's
// launchd session. A second Flair instance on one host (dev + prod, a
// second user, the Harper-app embedded-component shape) used to collide on
// that SAME label — `flair start`/`stop`/`restart` from either instance
// could silently unload/replace the OTHER instance's daemon (see
// test/unit/upgrade-data-snapshot.test.ts's header for the exact hazard
// this caused, pre-fix).
//
// The label now incorporates instance identity: a short deterministic hash
// of the RESOLVED data dir. Same data dir -> same label every run
// (idempotent init/start/stop); different data dirs -> different labels,
// so two instances can never collide. Every code path that touches the
// label goes through the helpers below — no scattered label string
// literals — and resolveLaunchdLabel()/migrateLegacyLaunchdLabel() handle
// finding + cleanly migrating a pre-flair#693 install off the bare legacy
// label so it is never orphaned.
const LEGACY_LAUNCHD_LABEL = "ai.tpsdev.flair";

function defaultLaunchAgentsDir(): string {
  return join(resolveHome(), "Library", "LaunchAgents");
}

/** Instance-scoped launchd label for `dataDir`: ai.tpsdev.flair.<8-hex-char sha256 of the resolved data dir>. */
function launchdLabel(dataDir: string): string {
  const hash = createHash("sha256").update(resolve(dataDir), "utf8").digest("hex").slice(0, 8);
  return `${LEGACY_LAUNCHD_LABEL}.${hash}`;
}

function launchdPlistPath(label: string, launchAgentsDir: string = defaultLaunchAgentsDir()): string {
  return join(launchAgentsDir, `${label}.plist`);
}

/** Every value buildLaunchdPlist() interpolates into the plist XML. */
export interface LaunchdPlistOptions {
  label: string;
  /** node binary that launchd execs (process.execPath). */
  execPath: string;
  /** harper.js entrypoint passed to node. */
  harperBinPath: string;
  /** cwd for the service — the installed flair package dir. */
  workingDirectory: string;
  dataDir: string;
  modelsDir: string;
  /** HARPER_SET_CONFIG payload; already JSON-stringified by the caller. */
  setConfig: string;
  adminUser: string;
  httpPort: number | string;
  /** OPERATIONSAPI_NETWORK_PORT value from opsNetworkPortValue(). */
  opsNetworkPort: string;
  /**
   * The pass-file launcher (flair#1573 slice a) — REQUIRED (flair#1693).
   *
   * There is no inline mode. The plist NEVER embeds HDB_ADMIN_PASSWORD:
   * ProgramArguments point at `launcher`, which reads the password from
   * `adminPassFile` (a 0600 file) at start time. `home` and `path` are the
   * HOME/PATH the launcher needs under launchd's minimal environment to start
   * Harper non-interactively.
   *
   * This is required so an inline plist (the shape `flair init` used to write,
   * putting the admin password into a config file) cannot be constructed at
   * all — a caller without a satisfiable pass file is a compile error, not a
   * silently downgraded plist (flair#1693, incident flair#1685).
   */
  passFile: {
    /** Absolute path to the product launcher script. */
    launcher: string;
    /** Absolute path to the 0600 admin-pass file. */
    adminPassFile: string;
    /** HOME value for the launchd environment. */
    home: string;
    /** PATH value for the launchd environment. */
    path: string;
  };
}

/**
 * Build the launchd plist for a Flair instance.
 *
 * Extracted from the `init` command so the XML escaping is unit-testable
 * without touching real launchd or ~/Library/LaunchAgents. EVERY interpolated
 * value goes through escapeXml() — including ones that look safe today (the
 * label is a hash, the ports are numbers), because "this field can't contain
 * a special character" is exactly the assumption that rots when a field's
 * source changes. A future key added to this template that skips escapeXml()
 * is the bug reappearing.
 *
 * Never log the return value: it embeds HDB_ADMIN_PASSWORD.
 */
export function buildLaunchdPlist(opts: LaunchdPlistOptions): string {
  const e = escapeXml;
  const passFile = opts.passFile;

  // ProgramArguments: exec the launcher, which reads the secret from a 0600
  // file and then execs node itself (so launchd still tracks Harper as the
  // job). There is deliberately no inline branch (flair#1693).
  const programArguments = `<array>
    <string>${e(passFile.launcher)}</string>
    <string>${e(passFile.adminPassFile)}</string>
    <string>${e(opts.execPath)}</string>
    <string>${e(opts.harperBinPath)}</string>
  </array>`;

  // EnvironmentVariables: no HDB_ADMIN_PASSWORD (the secret is read from the
  // file by the launcher), plus HOME + PATH, which the launcher needs under
  // launchd's minimal env to start Harper non-interactively. The entries are
  // buildInitLaunchdEnvironment's output.
  const environment = buildInitLaunchdEnvironment({
    dataDir: opts.dataDir,
    modelsDir: opts.modelsDir,
    setConfig: opts.setConfig,
    adminUser: opts.adminUser,
    httpPort: opts.httpPort,
    opsNetworkPort: opts.opsNetworkPort,
    home: passFile.home,
    path: passFile.path,
  });
  const environmentVariables = `<dict>
${Object.entries(environment)
  .map(([key, value]) => `    <key>${e(key)}</key><string>${e(value)}</string>`)
  .join("\n")}
  </dict>`;

  // Umask 077 (decimal 63): Harper bind()s operations-server at
  // 0777 & ~umask = 0700. Darwin #1704: chmod on that AF_UNIX inode
  // does not persist 0600. 0700 is owner-only; doctor classify is clean.
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${e(opts.label)}</string>
  <key>ProgramArguments</key>
  ${programArguments}
  <key>WorkingDirectory</key><string>${e(opts.workingDirectory)}</string>
  <key>EnvironmentVariables</key>
  ${environmentVariables}
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>Umask</key>
  <integer>63</integer>
  <key>StandardOutPath</key><string>${e(join(opts.dataDir, "log", "launchd-stdout.log"))}</string>
  <key>StandardErrorPath</key><string>${e(join(opts.dataDir, "log", "launchd-stderr.log"))}</string>
</dict>
</plist>`;
}

/**
 * Absolute path to the product-owned launchd launcher (flair#1573 slice a).
 * Shipped in the package under templates/launchd/; the plist's
 * ProgramArguments point at it in pass-file mode. `packageRoot` is injectable
 * so tests can point this at a fixture tree instead of the real package dir.
 */
export function launchdLauncherPath(packageRoot: string = flairPackageDir()): string {
  return join(packageRoot, "templates", "launchd", "start-flair-with-admin-pass.sh");
}

/**
 * Write `content` to `path` atomically: write to a temp file in the SAME
 * directory, then rename over the target. Same-fs rename is atomic on POSIX,
 * so a reader never observes a half-written file. `mode` is applied to the
 * temp file from creation (subject to umask) — pass 0o600 when `content`
 * holds a secret, so the secret is never briefly world-readable on disk
 * (flair#1573 slice a). `exactMode` is for restoring a captured file mode:
 * it sets that mode on the temporary file's descriptor before the rename.
 */
export function writeFileAtomic(path: string, content: string | Uint8Array, mode: number, options: { exactMode?: boolean } = {}): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    if (options.exactMode) {
      const fd = openSync(tmpPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, mode);
      try {
        writeFileSync(fd, content);
        fchmodSync(fd, mode);
      } finally {
        closeSync(fd);
      }
    } else {
      writeFileSync(tmpPath, content, { mode });
    }
    renameSync(tmpPath, path);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* best effort */ }
    throw err;
  }
}

export function writeAdminPassFile(path: string, content: string): void {
  let target: ReturnType<typeof lstatSync> | undefined;
  try {
    target = lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (target) {
    if (target.isSymbolicLink()) throw new Error(`Refusing to write admin password at ${path}: symbolic link`);
    if (!target.isFile()) throw new Error(`Refusing to write admin password at ${path}: not a regular file`);
    if (typeof process.getuid === "function" && target.uid !== process.getuid()) {
      throw new Error(`Refusing to write admin password at ${path}: owned by another user`);
    }
  }
  writeFileAtomic(path, content, 0o600, { exactMode: true });
}

/**
 * Which launchd label an existing installation for `dataDir` is actually
 * registered under right now. Prefers the new instance-scoped label if its
 * plist is present; falls back to the pre-flair#693 bare
 * LEGACY_LAUNCHD_LABEL if only THAT plist is present (so start/stop/
 * uninstall against an old install still find and manage it instead of
 * silently no-op'ing and orphaning it); otherwise returns the new label
 * with nothing registered yet (e.g. before the first `init`).
 * `launchAgentsDir` is injectable so tests can point this at a temp dir
 * instead of the real ~/Library/LaunchAgents.
 */
function resolveLaunchdLabel(
  dataDir: string,
  launchAgentsDir: string = defaultLaunchAgentsDir(),
): { label: string; plistPath: string; isLegacy: boolean } {
  const newLabel = launchdLabel(dataDir);
  const newPlistPath = launchdPlistPath(newLabel, launchAgentsDir);
  if (existsSync(newPlistPath)) return { label: newLabel, plistPath: newPlistPath, isLegacy: false };

  const legacyPlistPath = launchdPlistPath(LEGACY_LAUNCHD_LABEL, launchAgentsDir);
  if (existsSync(legacyPlistPath)) return { label: LEGACY_LAUNCHD_LABEL, plistPath: legacyPlistPath, isLegacy: true };

  return { label: newLabel, plistPath: newPlistPath, isLegacy: false };
}

/** Runs one `launchctl ...` shell command; injected so tests can record/mock without touching real launchd. */
type LaunchctlRunner = (cmd: string) => void;

/**
 * Test seam (flair#2040): the lint migrateLegacyLaunchdLabel runs when its
 * caller injects none — which is every start path — and the lint `flair init`
 * runs over the plist it writes when it retires a legacy registration
 * (flair#2078). Lets a command-level test drive `flair start`, the start leg
 * and init's launchd step with a lint that throws. Production leaves this
 * unset.
 */
let launchdMigrationLintForTests: ((content: string) => string | null) | null = null;

export function setLaunchdMigrationLintForTests(lint: ((content: string) => string | null) | null): void {
  launchdMigrationLintForTests = lint;
}

/**
 * Run `lint` over a replacement plist before anything is unloaded (flair#2040,
 * flair#2078): the problem line it reports, or null when it passed. A lint that
 * THROWS instead of answering (its temporary copy could not be created, written
 * or removed, say) checked nothing. That is a LaunchdValidationRefusal whose
 * message is `refusal("the lint failed: <error>")`: never a pass, and never a
 * plain error that escapes the caller's refusal handling.
 */
function lintReplacementPlist(
  content: string,
  lint: (content: string) => string | null,
  refusal: (failure: string) => string,
): string | null {
  try {
    return lint(content);
  } catch (err: any) {
    throw new LaunchdValidationRefusal(refusal(`the lint failed: ${err?.message ?? String(err)}`));
  }
}

/**
 * Migrate a pre-flair#693 legacy-labeled launchd service to the new
 * instance-scoped label for `dataDir`: unload the legacy service FIRST,
 * then rewrite its plist content under the new label/path (same content,
 * only the <Label> value and filename change) and remove the legacy plist
 * file. There is never a moment where both the legacy and new labels are
 * registered for the same data dir. No-op (migrated: false) if there's
 * nothing legacy to migrate, or the new label is already registered.
 *
 * flair#2040: before anything is unloaded, the legacy plist must be readable,
 * and the replacement content must carry the expected Label and pass
 * `opts.lint` (plutil -lint by default). Any of these failing throws a
 * LaunchdValidationRefusal with nothing unloaded, written or removed — and so
 * does a lint that throws instead of answering.
 */
function migrateLegacyLaunchdLabel(
  dataDir: string,
  runLaunchctl: LaunchctlRunner,
  launchAgentsDir: string = defaultLaunchAgentsDir(),
  uid: number = currentUid(),
  opts: {
    settleMs?: number;
    sleep?: (ms: number) => void;
    /**
     * Syntax check of the replacement plist content: a problem line, or null
     * when it passed. Defaults to `plutil -lint` over a temp copy
     * (lintLaunchdPlistContent); injected so tests never depend on the host.
     */
    lint?: (content: string) => string | null;
  } = {},
): { migrated: boolean; label: string; plistPath: string } {
  const resolved = resolveLaunchdLabel(dataDir, launchAgentsDir);
  if (!resolved.isLegacy) {
    return { migrated: false, label: resolved.label, plistPath: resolved.plistPath };
  }

  const newLabel = launchdLabel(dataDir);
  const newPlistPath = launchdPlistPath(newLabel, launchAgentsDir);

  // flair#2040: read and validate the plist BEFORE unloading anything. Every
  // refusal up to the legacy bootout below is a LaunchdValidationRefusal:
  // nothing has been loaded or unloaded, and the callers must not boot out the
  // legacy job in response to it.
  let legacyContent: string;
  try {
    legacyContent = readFileSync(resolved.plistPath, "utf-8");
  } catch (err: any) {
    throw new LaunchdValidationRefusal(
      `not migrating off the legacy launchd label: could not read the legacy plist ${resolved.plistPath} (${err?.code ?? err}). ` +
        "Nothing was unloaded, and the legacy plist was left as it was.",
    );
  }
  // Use a function replacer to avoid $-sensitivity in the replacement
  // string (flair#919). String.prototype.replace interprets $&, $', $`
  // etc. in the replacement even when the search value is a plain string.
  const labelSearch = `<key>Label</key><string>${LEGACY_LAUNCHD_LABEL}</string>`;
  const labelReplacement = `<key>Label</key><string>${newLabel}</string>`;
  const newContent = legacyContent.replace(labelSearch, () => labelReplacement);
  // Refuse to propagate a malformed plist: if the Label wasn't found,
  // the plist is not what we expect and migration must not write it.
  if (newContent === legacyContent) {
    throw new LaunchdValidationRefusal(
      `Legacy plist at ${resolved.plistPath} does not contain the expected ` +
      `Label key — it may be malformed or from an unknown Flair version. ` +
      `Remove it manually and re-run 'flair init'.`,
    );
  }
  // flair#2040: a plist that still carries the expected Label can be malformed
  // XML, which bootstrap would reject only AFTER the legacy job was unloaded.
  // Lint the replacement content now, before anything is unloaded; a lint that
  // could not run is a failed check, not a pass. So is a lint that THREW (its
  // temporary copy could not be created, written or removed, say): every lint
  // exception is a validation refusal here. A plain error would reach the start
  // paths' failed-LOAD handling, which boots the legacy job out.
  const lint = opts.lint ?? launchdMigrationLintForTests ?? lintLaunchdPlistContent;
  const lintProblem = lintReplacementPlist(newContent, lint, (failure) =>
    `not migrating off the legacy launchd label: the replacement plist for ${newLabel} could not be validated ` +
      `(${failure}). Nothing was unloaded, and the legacy plist ${resolved.plistPath} was left as it was.`,
  );
  if (lintProblem !== null) {
    throw new LaunchdValidationRefusal(
      `not migrating off the legacy launchd label: the replacement plist for ${newLabel} failed validation ` +
        `(${lintProblem}). Nothing was unloaded, and the legacy plist ${resolved.plistPath} was left as it was.`,
    );
  }

  // Targeted at the GUI domain the preflight probed (flair#2040), not the
  // domain launchctl would infer for this process — and VERIFIED: migrating
  // while the legacy job may still be loaded would leave launchd two jobs for
  // one data directory.
  const legacyGone = ensureLaunchdJobAbsent({ run: runLaunchctl, domain: launchdGuiDomain(uid), label: LEGACY_LAUNCHD_LABEL, settleMs: opts.settleMs, sleep: opts.sleep });
  if (legacyGone !== null) {
    throw new Error(
      `not migrating off the legacy launchd label: ${legacyGone}. The legacy plist ${resolved.plistPath} was left as it was.`,
    );
  }

  writeFileSync(newPlistPath, newContent);
  // Two plists for one data directory would give launchd two jobs at the next
  // login: a legacy plist that cannot be removed undoes the migration.
  try {
    unlinkSync(resolved.plistPath);
  } catch (err: any) {
    if (err?.code !== "ENOENT") {
      try { unlinkSync(newPlistPath); } catch { /* reported below */ }
      throw new Error(
        `not migrating off the legacy launchd label: could not remove ${resolved.plistPath} (${err?.code ?? err}); ` +
          `${newPlistPath} was removed again.`,
      );
    }
  }

  return { migrated: true, label: newLabel, plistPath: newPlistPath };
}

/**
 * Result of attempting to clean up a legacy (pre-flair#693) launchd plist
 * during init. The plist is only touched when it belongs to this data dir.
 */
type LegacyCleanupResult =
  | { action: "none" }
  | { action: "unloaded"; deleteFailed?: string }
  // flair#2040: the job could not be shown unloaded, so its plist was KEPT —
  // the caller must not report the retirement, nor leave a second plist beside it.
  | { action: "unload-unconfirmed"; unloadFailed: string }
  | { action: "skipped-foreign"; foreignDataDir: string }
  | { action: "skipped-unknown" };

/**
 * Clean up a pre-flair#693 legacy launchd plist (ai.tpsdev.flair) during
 * init, but ONLY when it belongs to the data dir being initialised.
 *
 * flair#966: the legacy plist is a single global label — init must not
 * unload/delete it unless ROOTPATH proves it serves this data dir.
 *
 * `runLaunchctl` is injected so tests can record/mock without touching
 * real launchd. The caller (init) passes a real execSync wrapper; tests
 * pass a recording stub.
 */
function cleanupLegacyLaunchdPlist(
  dataDir: string,
  plistDir: string,
  runLaunchctl: LaunchctlRunner,
  uid: number = currentUid(),
  opts: { settleMs?: number; sleep?: (ms: number) => void } = {},
): LegacyCleanupResult {
  const legacyPlistPath = launchdPlistPath(LEGACY_LAUNCHD_LABEL, plistDir);
  if (!existsSync(legacyPlistPath)) return { action: "none" };

  const legacyRootPath = readPlistRootPath(legacyPlistPath);
  const legacyOwnedByUs = legacyRootPath !== null && resolve(legacyRootPath) === resolve(dataDir);

  if (legacyOwnedByUs) {
    let deleteFailed: string | undefined;
    // flair#2040: targeted at the GUI domain, only when the job is loaded
    // there, and VERIFIED gone afterwards (ensureLaunchdJobAbsent) — a bootout
    // error is reported, never read as success. Callers that may be booting
    // out the job SERVING the instance must preflight + restore
    // (registerInitLaunchdService); this helper is the PROVEN-not-serving
    // cleanup.
    const domain = launchdGuiDomain(uid);
    const gone = ensureLaunchdJobAbsent({ run: runLaunchctl, domain, label: LEGACY_LAUNCHD_LABEL, settleMs: opts.settleMs, sleep: opts.sleep });
    if (gone !== null) {
      // The job may still be loaded: its plist is KEPT (removing it would
      // orphan a loaded job), and the caller reports the uncertainty.
      console.error(
        `Failed to unload legacy launchd service (${LEGACY_LAUNCHD_LABEL}): ${gone}. ` +
          `It may still be loaded, so its plist at ${legacyPlistPath} was left in place — unload it with: ` +
          `launchctl bootout ${domain}/${LEGACY_LAUNCHD_LABEL}`,
      );
      return { action: "unload-unconfirmed", unloadFailed: gone };
    }
    try {
      unlinkSync(legacyPlistPath);
      // No check mark (flair#2040): retiring the legacy plist is not launchd
      // managing this instance — only the strict verifier licenses a ✓.
      console.log(
        `Retired the legacy launchd plist (${LEGACY_LAUNCHD_LABEL}) at ${legacyPlistPath}; its job is not loaded (verified).`,
      );
    } catch (err: any) {
      deleteFailed = err?.message ?? String(err);
      console.error(
        `Failed to remove legacy launchd plist at ${legacyPlistPath}: ` +
          `${deleteFailed}. Remove it manually.`,
      );
    }
    return { action: "unloaded", deleteFailed };
  }

  if (legacyRootPath !== null) {
    console.log(
      `Skipped legacy launchd cleanup: the plist at ${legacyPlistPath} ` +
        `belongs to data dir ${resolve(legacyRootPath)}, not ${resolve(dataDir)} — ` +
        `that is a different Flair instance.`,
    );
    return { action: "skipped-foreign", foreignDataDir: resolve(legacyRootPath) };
  }

  console.log(
    `Skipped legacy launchd cleanup: could not determine which data dir ` +
      `the plist at ${legacyPlistPath} serves. ` +
      `If it is yours, remove it manually with: rm "${legacyPlistPath}"`,
  );
  return { action: "skipped-unknown" };
}

/**
 * Load + start `dataDir`'s launchd service, migrating off a pre-flair#693
 * legacy registration FIRST if one is found (migrateLegacyLaunchdLabel
 * above). Call order is load-bearing — boot out legacy -> boot out new ->
 * bootstrap new -> kickstart new, never a window with both registered — and
 * pinned by test/unit/launchd-label.test.ts.
 *
 * Every command names the GUI domain (flair#2040): `launchctl bootout
 * gui/<uid>/<label>`, `bootstrap gui/<uid> <plist>`, `kickstart
 * gui/<uid>/<label>` — the domain the preflight probed — instead of the legacy
 * `unload`/`load`/`start`, which act on whatever domain launchctl infers for the
 * calling process. See loadLaunchdJob for the bootout-settle retry and the
 * `strict` option. A `kickstart` failure propagates so callers can fall back
 * to a direct (non-launchd) start or restore.
 *
 * Shared by the `start` command and startFlairProcess() (restart/upgrade/
 * snapshot). Doctor's repair and init's legacy migration run the same
 * sequence — loadLaunchdJob — in `strict` mode, after their own preflight.
 */
function ensureLaunchdServiceLoaded(
  dataDir: string,
  runLaunchctl: LaunchctlRunner,
  launchAgentsDir: string = defaultLaunchAgentsDir(),
  opts: { uid?: number; strict?: boolean; settleMs?: number; sleep?: (ms: number) => void } = {},
): { label: string; plistPath: string; migrated: boolean } {
  const uid = opts.uid ?? currentUid();
  const migration = migrateLegacyLaunchdLabel(dataDir, runLaunchctl, launchAgentsDir, uid, { settleMs: opts.settleMs, sleep: opts.sleep });
  loadLaunchdJob({
    run: runLaunchctl,
    domain: launchdGuiDomain(uid),
    label: migration.label,
    plistPath: migration.plistPath,
    strict: opts.strict,
    settleMs: opts.settleMs,
    sleep: opts.sleep,
  });
  return migration;
}

function configPath(): string {
  // Check both .yaml and .yml extensions
  return flairConfigPath();
}

/**
 * `~/.flair/config.yaml`'s `port:` — the PER-USER file, which describes the
 * default install and only the default install (flair#914).
 *
 * Kept for the commands that have no `--data-dir` of their own and therefore
 * genuinely mean the default instance, and as the source the instance-local
 * migration reads from. Anything that resolves a port for a NAMED instance
 * must go through `resolveHttpPort`, not this.
 *
 * Parsed as YAML, never regex-matched (flair#1719). A line-anchored
 * `/port:\s*(\d+)/` misses valid configs the moment the value is quoted
 * (`port: "9926"`), has whitespace before the colon (`port : 9926`), or a
 * commented-out prior value appears first (`# port: 19926`) — in those cases
 * the reader silently fell through to DEFAULT_PORT and the CLI talked to
 * 19926 while the file said 9926. Parsing the document reads the value the
 * user actually wrote, regardless of quoting or surrounding comments.
 */
function readPortFromConfig(path: string = configPath()): number | null {
  return readPortsFromConfig(path).port;
}

/**
 * `port` and `opsPort` of ~/.flair/config.yaml from ONE read of the file, so
 * that the two belong together even when the file is replaced meanwhile
 * (flair#3669). If YAML parsing fails, the legacy `opsPort:` line match is
 * tried for an unquoted numeric value, so that `writeConfig` can preserve a
 * recognized port.
 */
function readPortsFromConfig(path: string = configPath()): { port: number | null; opsPort: number | null } {
  let text: string;
  try {
    if (!existsSync(path)) return { port: null, opsPort: null };
    text = readFileSync(path, "utf-8");
  } catch {
    return { port: null, opsPort: null };
  }
  try {
    const parsed = parseYaml(text);
    if (parsed && typeof parsed === "object") {
      const { port, opsPort } = parsed as Record<string, any>;
      // With a valid `port`, an `opsPort` that is a list or a mapping is ignored and `port` is kept.
      const isPortText = typeof opsPort === "string" || typeof opsPort === "number";
      return { port: harperPortValue(port), opsPort: isPortText ? harperPortValue(opsPort) : null };
    }
  } catch { /* YAML parsing or a field's conversion failed: try the legacy line match */ }
  return { port: null, opsPort: harperPortValue(text.match(/^\s*opsPort:\s*(\d+)/m)?.[1]) };
}

// ─── Harper's own config: where an instance's port actually lives (flair#914) ─
//
// `~/.flair/config.yaml` records ONE port for the whole user. `flair init
// --data-dir X --port P` wrote it unconditionally, so a second instance
// overwrote the first's recorded port and `resolveHttpPort()` then answered a
// per-instance question from a file that cannot tell instances apart — with no
// data dir as input at all.
//
// This is the dual of flair#902 (fixed in flair#910): that one resolved the
// INSTANCE from the wrong directory; this one resolved the PORT from a file
// that has no notion of instances. The fix is the same shape flair#910
// established — the data directory IS the instance identity, and everything
// else derives from it.
//
// The port is read from HARPER'S config, not a Flair-owned file beside it.
// Harper writes `<dataDir>/harper-config.yaml` at install (configUtils'
// `createConfigFile`) and rewrites it from its environment on EVERY boot, so it
// records `rootPath`, `http.port` and `operationsApi.network.port` for the
// instance served from this directory — written by the process that actually
// binds the sockets. That is what makes it authoritative.
//
// A Flair-owned file recording the same three facts (the `flair-instance.yaml`
// this replaces) was a fourth artefact duplicating the first, with nothing to
// reconcile the two. It does not stay true: boot an existing data directory on
// a different port and Harper updates its own config while the Flair copy keeps
// the old number — a silent wrong answer that looks authoritative. Measured, not
// theorised.
//
// The layering this restores: Harper core owns the data root and the ports, the
// Flair component owns memory semantics, local wrappers own convenience.
//
// Everything here is a PLAIN FILE READ. Resolution must work while the instance
// is DOWN — locating a stopped instance is most of what `flair start`, `stop`
// and `doctor` are for — so it must never require the process it is trying to
// find.
//
// Enumeration (`flair instances`) is deliberately NOT accommodated here. If it
// ever lands it is a DERIVED registry written by a scan, never by `init`, so
// that it can be stale without being wrong.

/**
 * Harper's config filenames, in Harper's own resolution order — current name
 * first, pre-rename legacy name second (harper `bin/run.js` and
 * `config/configUtils.js` both fall back this way, and `docs/rem.md` documents
 * the pair). An install predating the rename still serves from the legacy name,
 * so reading only the current one would make a working instance unaddressable.
 */
const HARPER_CONFIG_FILENAMES = ["harper-config.yaml", "harperdb-config.yaml"] as const;

/** Harper's config file for `dataDir`, or null when Harper has written none there yet. */
function harperConfigPath(dataDir: string): string | null {
  const dir = resolve(dataDir);
  for (const name of HARPER_CONFIG_FILENAMES) {
    const p = join(dir, name);
    if (existsSync(p)) return p;
  }
  return null;
}

/**
 * Parse Harper's config for `dataDir`. Returns null when absent or unreadable —
 * a malformed config is Harper's problem to report, and resolution falling back
 * to its next rung beats a crash in an unrelated command.
 *
 * Parsed as YAML, never regex-matched. The values wanted here are NESTED
 * (`http.port`, `operationsApi.network.port`), so line-anchored matching on a
 * bare key name would find `port:` under whichever block came first — wrong
 * answer, not just an ugly one. It is also how the predecessor earned a
 * blocking `detect-non-literal-regexp` SAST finding for building a RegExp from
 * a key name.
 */
function readHarperConfig(dataDir: string): Record<string, any> | null {
  try {
    const p = harperConfigPath(dataDir);
    if (!p) return null;
    const parsed = parseYaml(readFileSync(p, "utf-8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, any>) : null;
  } catch { /* ignore — see doc comment */ }
  return null;
}

// `harperPortValue` lives in `./lib/harper-port-value.js` so the runtime
// resources under `resources/` share the ONE parser with the CLI, rather than
// each interpolating `HTTP_PORT` by hand. Re-exported here for existing
// importers of this module (e.g. the launchd doctor integration test).
export { harperPortValue };

/** This instance's HTTP port, from Harper's own config in its data directory. */
function readPortFromHarperConfig(dataDir: string): number | null {
  return harperPortValue(readHarperConfig(dataDir)?.http?.port);
}

/** Which instance a command is addressing: `--data-dir` if given, else the default install. */
function instanceDataDir(opts: { dataDir?: string }): string {
  return opts.dataDir ? resolve(opts.dataDir) : defaultDataDir();
}

function isDefaultDataDir(dataDir: string): boolean {
  return resolve(dataDir) === resolve(defaultDataDir());
}

/**
 * Read the persisted ops-API bind host from ~/.flair/config.yaml (flair#863).
 * Line-anchored so it can't be satisfied by some other key that merely ends
 * in `opsBind`, and quote-tolerant because a hand-edited config may quote it.
 *
 * `path` is injected the same way launchdPlistPath's `launchAgentsDir` is —
 * so tests exercise the real parse against a temp file instead of the
 * developer's own ~/.flair.
 */
function readOpsBindFromConfig(path: string = configPath()): string | null {
  try {
    if (existsSync(path)) {
      const yaml = readFileSync(path, "utf-8");
      const m = yaml.match(/^\s*opsBind:\s*["']?([^"'\s#]+)["']?/m);
      if (m && m[1]) return m[1];
    }
  } catch { /* ignore */ }
  return null;
}

/**
 * Read the persisted HTTP bind host from ~/.flair/config.yaml.
 *
 * Same shape and rationale as `readOpsBindFromConfig`: line-anchored so another
 * key ending in `httpBind` cannot satisfy it, quote-tolerant because a
 * hand-edited config may quote it. `path` is injectable so tests exercise the
 * real parse against a temp file.
 */
export function readHttpBindFromConfig(path: string = configPath()): string | null {
  try {
    if (existsSync(path)) {
      const yaml = readFileSync(path, "utf-8");
      const m = yaml.match(/^\s*httpBind:\s*["']?([^"'\s#]+)["']?/m);
      if (m && m[1]) return m[1];
    }
  } catch { /* ignore */ }
  return null;
}

/** Read the persisted ops-API port from ~/.flair/config.yaml (flair#863), as `readPortsFromConfig` finds it. */
function readOpsPortFromConfig(path: string = configPath()): number | null {
  return readPortsFromConfig(path).opsPort;
}

/**
 * The HTTP value treated as NAMED: a `--port` value accepted by the existing
 * resolver, else the first `:digits` match in `FLAIR_URL` converted to a number;
 * null when neither supplies one. These are the first two rungs of
 * `resolveHttpPort`, which reads them through this function, so
 * `resolveAgentHomeTarget` and `resolveHttpPort` agree on what was named.
 */
function namedHttpPort(opts: { port?: string | number }): number | null {
  const typed = typedPort(opts);
  if (typed !== null) return typed;
  const envUrl = process.env.FLAIR_URL;
  if (envUrl) {
    const m = envUrl.match(/:(\d+)/);
    if (m) return Number(m[1]);
  }
  return null;
}

/**
 * Unified port resolution: `--port` flag > `FLAIR_URL` env > Harper's own config
 * in the instance's data directory > (default install only) the per-user config
 * > default.
 *
 * Every command that talks to Harper MUST use this helper.
 *
 * `opts.dataDir` names the instance (flair#914). Commands without a
 * `--data-dir` flag do not carry one and therefore mean the default install,
 * which is what they have always meant.
 *
 * `mode` distinguishes ADDRESSING an instance that is expected to exist from
 * CREATING one:
 *
 *   - `"address"` (default) — a non-default data directory Harper has never
 *     written a config into is a hard error. That case is precisely the bug
 *     this fixes: falling back to the per-user file would answer with some
 *     OTHER instance's port, which is a silent wrong answer wearing a
 *     migration. The default install keeps today's behaviour exactly.
 *   - `"create"` — `flair init`, which is establishing the instance rather
 *     than looking one up. An unknown instance takes DEFAULT_PORT, the same as
 *     a clean install has always done, instead of the refusal that would make
 *     `flair init --data-dir <new>` impossible.
 *
 * The "create" rung is load-bearing rather than hypothetical (flair#928).
 * `init`'s `--port` used to carry a commander default of DEFAULT_PORT, so
 * `opts.port` was ALWAYS set there and this function returned on the first rung
 * — including when re-initialising an instance already serving a different
 * port, which was silently renumbered to DEFAULT_PORT. Commander cannot tell
 * "the user passed the default" from "the user passed nothing", so the default
 * was the bug. It is gone; a bare `init` now falls through to the ladder, and
 * only a directory no instance has ever been served from reaches DEFAULT_PORT.
 *
 * Nothing is copied, migrated or written here. Harper's config already IS the
 * per-instance record, so there is no second file to keep in step — which is
 * the whole reason the port is read from it. The per-user file stays exactly as
 * it is for the default install that has always relied on it.
 */
function resolveHttpPort(opts: { port?: string | number; dataDir?: string }, mode: "address" | "create" = "address"): number {
  const named = namedHttpPort(opts);
  if (named !== null) return named;

  const dataDir = instanceDataDir(opts);

  // 1. Harper's own config for this instance. Once Harper has written one it is
  //    the only answer — it is maintained by the process that binds the socket.
  const harperPort = readPortFromHarperConfig(dataDir);
  if (harperPort !== null) return harperPort;

  // 2. Harper has written nothing here. For the DEFAULT install the per-user
  //    file is about this instance by definition — a single-instance install is
  //    the overwhelmingly common case and its recorded port is correct — so it
  //    stays the answer for existing installs. Read, never rewritten.
  if (isDefaultDataDir(dataDir)) {
    return readPortFromConfig() ?? DEFAULT_PORT;
  }

  // 3. A non-default directory Harper has never written to. `init` may go on to
  //    create the instance; nothing else may guess.
  if (mode === "create") return DEFAULT_PORT;

  throw new Error(
    `cannot determine which port ${dataDir} serves: Harper has written no config there `
      + `(no ${HARPER_CONFIG_FILENAMES.join(" or ")}), so that directory does not hold an instance yet. `
      + `Falling back to ~/.flair/config.yaml would answer with the port of a DIFFERENT instance — that file records one port `
      + `for the whole user, not one per data directory. `
      + `Pass --port <port> to say which port that instance serves, or run 'flair init --data-dir ${dataDir} --port <port>' to create it.`,
  );
}

// HTTP order: --target > --url > positive --port on 127.0.0.1 > FLAIR_TARGET > FLAIR_URL > local defaults.
//
// Every user-facing command that talks to a Flair instance should call this
// instead of hand-rolling the precedence. Keeps remote-target switching
// (e.g. CI hitting Fabric) consistent across `flair status`, `flair search`,
// `flair bootstrap`, etc.
function resolveBaseUrl(opts: { target?: string; url?: string; port?: string | number }): string {
  const typed = typedPort(opts);
  return (
    opts.target
    || opts.url
    || (typed !== null ? `http://127.0.0.1:${typed}` : undefined)
    || process.env.FLAIR_TARGET
    || process.env.FLAIR_URL
    || `http://127.0.0.1:${resolveHttpPort(opts)}`
  );
}

/**
 * The `~/.flair/config.yaml` port when it differs from the port
 * `resolveHttpPort` would use — the fallback candidate for flair#1719.
 *
 * For the default install `resolveHttpPort` reads Harper's own boot record
 * (`<dataDir>/harper-config.yaml`), which is authoritative for the port the
 * instance *last* bound but can be stale relative to the per-user config the
 * operator edits (the config says 9926 while Harper's record still says
 * 19926 from an earlier boot). When the recorded port has no daemon and the
 * configured port does, callers use this to reach the daemon the operator
 * actually configured instead of reporting the recorded port unreachable.
 *
 * Returns `null` when an explicit override is in play (nothing to fall back
 * from) — a --target, a --url, FLAIR_TARGET, FLAIR_URL, or a positive --port — or
 * when the two ports already agree.
 */
function alternateConfiguredLocalPort(opts: { target?: string; url?: string; port?: string | number }): number | null {
  if (opts.target || opts.url || typedPort(opts) !== null || process.env.FLAIR_TARGET || process.env.FLAIR_URL) return null;
  const configured = readPortFromConfig();
  if (configured === null) return null;
  const resolved = resolveHttpPort(opts);
  return configured === resolved ? null : configured;
}

// Resolve agent id from --agent flag or FLAIR_AGENT_ID env (flag > env).
// The low-level helper with no debug line — used where only the flag/env pair
// is wanted (e.g. the upgrade path that then applies its own key-dir floor).
// Delegates to the canonical core so the flag>env precedence lives in exactly
// one place (flair#1183). Returns null if neither is set; caller decides
// whether that's fatal.
function resolveAgentIdOrEnv(opts: { agent?: string }): string | null {
  return resolveSigningIdentity(opts).agentId;
}

// ── The ONE signing-identity seam every user-facing command family calls ──────
//
// Precedence (flair#1183): --agent flag > FLAIR_AGENT_ID env > config profile.
//
// This seam pins the top two tiers — the flag and the env — and resolves the
// signer ONCE, at the command boundary, threading the result down to
// api()/authedRequest as an AUTHORITATIVE value. That is the whole fix: a lower
// layer must never re-derive the signer from the environment behind the
// command's back (api() used to, signing as FLAIR_AGENT_ID even when --agent
// named someone else).
//
// The third tier — the "config profile" — is the machine's ambient credential
// (the ~/.flair/admin-pass file and the Ed25519 agent-key FLOOR), applied BELOW
// this by authedRequest (src/lib/auth-resolve.ts tiers 4-5) when this seam
// resolves nothing. It is deliberately NOT a name lookup here: making a
// forgotten --agent silently resolve to some configured identity is the exact
// silent-substitution this issue is about, and it would also turn every
// "identity required" command into one that guesses. So when neither flag nor
// env is set this returns null, and the caller either demands an explicit
// identity (agent-scoped commands) or lets authedRequest apply the ambient
// config-profile credential. Emits the FLAIR_DEBUG line naming the resolved
// agentId + which source won, so operator, CLI, and server cannot silently
// disagree about who's calling.
function resolveSigningIdentityFor(
  opts: { agent?: string },
  command?: string,
): ResolvedSigningIdentity {
  const resolved = resolveSigningIdentity(opts);
  emitSigningIdentityDebug(resolved, command);
  return resolved;
}

// Same seam, returning the full ResolvedSigningIdentity (agentId + source) so
// callers can thread the source down to api()/authedRequest. The source is what
// lets authedRequest distinguish a flag-pinned agent (--agent X, flair#1500)
// from an env-pinned one (FLAIR_AGENT_ID) — the flag must sign as itself BEFORE
// env admin, while the env keeps its legacy Basic behavior. Still emits the
// debug line via resolveSigningIdentityFor.
function resolveSigningAgentId(opts: { agent?: string }, command?: string): ResolvedSigningIdentity {
  return resolveSigningIdentityFor(opts, command);
}

// ── Shared credential/identity flag surface (flair#1106) ─────────────────────
// Sibling commands (memory add, backup, federation sync) used to drift on
// the same concepts: `--admin-pass-file` existed on backup/sync but was an
// unknown option on `memory add`, and `memory add --agent` was a commander
// requiredOption so FLAIR_AGENT_ID could never satisfy it. One helper owns
// the credential flag names/shapes; identity (`--agent`) stays optional so
// the env fallback can actually apply. This does not invent a new auth
// model — it only declares the flags authedRequest already resolves.

/** Flag strings the sibling commands must share (name + argument shape). */
export const SHARED_CREDENTIAL_FLAGS = {
  adminPass: "--admin-pass <pass>",
  adminPassFile: "--admin-pass-file <path>",
  adminUser: "--admin-user <name>",
} as const;

export const SHARED_IDENTITY_FLAGS = {
  agent: "--agent <id>",
} as const;

function addSharedCredentialOptions(cmd: Command): Command {
  return addAdminPassOptions(cmd)
    .option(SHARED_CREDENTIAL_FLAGS.adminUser, "Admin username for Basic auth (env: FLAIR_ADMIN_USER; default: admin)");
}

function addSharedIdentityOption(cmd: Command): Command {
  return cmd.option(SHARED_IDENTITY_FLAGS.agent, "Agent ID (or set FLAIR_AGENT_ID env)");
}

// Ops port resolution: valid --ops-port flag > FLAIR_OPS_PORT env > config opsPort > httpPort - 1.
// An explicit invalid --ops-port refuses; it never falls through to another rung.
//
// `httpPortBase` is the HTTP port the last rung derives from. A caller that
// already resolved the HTTP port — or, for `flair doctor`, probed the port it
// actually reached — passes it so that rung matches that port rather than
// re-resolving the configured one (flair#2562).
//
// Deliberately NOT routed through Harper's per-instance config the way
// resolveHttpPort is (flair#914). The last rung couples the ops port to the HTTP
// port the CALLER named, and that coupling is what makes `flair init --port N`
// land its ops API at N-1 on a host that already runs an instance. A Harper rung
// above it would answer that call with the EXISTING instance's ops port instead,
// which is the bug flair#914 fixed pointing the other way. The ops port becomes
// per-instance when the lifecycle commands grow `--data-dir` and there is a
// named instance to attribute it to.
function resolveOpsPort(opts: { opsPort?: string | number; port?: string | number }, httpPortBase?: number): number {
  if (opts.opsPort !== undefined && opts.opsPort !== null) {
    const n = Number(opts.opsPort);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) return n;
    console.error(
      `Error: invalid --ops-port ${JSON.stringify(String(opts.opsPort))}. `
        + "Pass an integer from 1 to 65535, or omit --ops-port to use FLAIR_OPS_PORT, local config, or the resolved HTTP port minus one.",
    );
    process.exit(1);
  }
  const envOps = process.env.FLAIR_OPS_PORT;
  if (envOps) return Number(envOps);
  // Try reading from config
  try {
    const p = configPath();
    if (existsSync(p)) {
      const yaml = readFileSync(p, "utf-8");
      const m = yaml.match(/opsPort:\s*(\d+)/);
      if (m) return Number(m[1]);
    }
  } catch { /* ignore */ }
  // Default: httpPort - 1
  return (httpPortBase ?? resolveHttpPort(opts)) - 1;
}

/** The named refusal for a configured-pair conflict or an unpaired one-sided target (flair#2474). */
export const AMBIGUOUS_INSTANCE_TARGET_ERROR = "ambiguous_instance_target";

/**
 * The port pair one target addresses, and whether config bound it
 * (flair#2474, flair#3135). `pairBound` is true when the pair came from a
 * COMPLETE configured pair: both ports were recorded, and the target equals
 * that pair (an unnamed port is taken from it). A pair the caller named that
 * matches no complete configured pair, and a derived one, are not bound.
 */
export interface AgentHomeTarget {
  httpPort: number;
  opsPort: number;
  pairBound: boolean;
}

/** The remedy appended to an {@link AMBIGUOUS_INSTANCE_TARGET_ERROR} refusal. */
export const INSTANCE_TARGET_REMEDY = "Pass both ports (--port and --ops-port) for one instance.";

/** Inputs to {@link decideAgentHomeTarget}. */
export interface AgentHomeTargetInputs {
  /** The HTTP port `resolveHttpPort` resolved. */
  httpPort: number;
  /** Whether the caller NAMED that HTTP port (`--port` or `FLAIR_URL`), rather than it being derived. */
  httpNamed: boolean;
  /** The ops port the caller NAMED (`--ops-port` or `FLAIR_OPS_PORT`), or null. */
  namedOps: number | null;
  /** The HTTP port resolved from config, or null. */
  configuredHttp: number | null;
  /** The ops port resolved from config, or null. */
  configuredOps: number | null;
  /** The ops port the ordinary ladder (`resolveOpsPort`) derives from the resolved HTTP port `httpPort`; used only when neither port is named and the config records no complete pair. */
  deriveOps: () => number;
}

/**
 * The pairing rule of {@link resolveAgentHomeTarget} (flair#2474).
 * With a COMPLETE configured pair (both ports recorded):
 *   - an ops port that is not named is the pair's ops port;
 *   - if exactly ONE of the two ports equals its side of the pair, the target is
 *     REFUSED: the target conflicts with the configured pair;
 *   - if both equal the pair, the pair is used; if NEITHER does, the ports are
 *     used as given (from resolveAgentHomeTarget that happens only when the
 *     caller named both, since a port it does not name is the pair's).
 *
 * With NO complete configured pair resolved (one side or both null):
 *   - exactly one port named is REFUSED: its counterpart cannot be established
 *     from a configured pair, so the two could address different instances;
 *   - both named: used as given;
 *   - neither named: the HTTP port as resolved and the ops port from `deriveOps`.
 *
 * Ports used "as given" are NOT VERIFIED: nothing here contacts an instance to
 * confirm that two named ports belong to one instance.
 */
export function decideAgentHomeTarget(i: AgentHomeTargetInputs): AgentHomeTarget {
  const { httpPort, httpNamed, namedOps, configuredHttp, configuredOps } = i;
  const remedy = INSTANCE_TARGET_REMEDY;
  if (configuredHttp !== null && configuredOps !== null) {
    const opsPort = namedOps ?? configuredOps;
    const httpMatches = httpPort === configuredHttp;
    const opsMatches = opsPort === configuredOps;
    if (httpMatches !== opsMatches) {
      throw new Error(
        `${AMBIGUOUS_INSTANCE_TARGET_ERROR}: the target (HTTP port ${httpPort}, ops port ${opsPort}) conflicts with the configured pair — `
          + `the config pairs HTTP ${configuredHttp} with ops ${configuredOps}. ${remedy}`,
      );
    }
    // Both sides equal the configured pair (or neither does — only when the
    // caller named both, since an unnamed port is taken from the pair).
    return { httpPort, opsPort, pairBound: httpMatches && opsMatches };
  }
  const opsNamed = namedOps !== null;
  if (httpNamed !== opsNamed) {
    const [named, namedPort, other]: ["HTTP" | "ops", number, "HTTP" | "ops"] = httpNamed ? ["HTTP", httpPort, "ops"] : ["ops", namedOps!, "HTTP"];
    throw new IncompleteInstancePairError(
      `${AMBIGUOUS_INSTANCE_TARGET_ERROR}: only the ${named} port (${namedPort}) was named, and no complete port pair could be resolved from config `
        + `(HTTP ${configuredHttp ?? "none"}, ops ${configuredOps ?? "none"}) to take the ${other} port from, so the two ports could address different instances. ${remedy}`,
      named,
      other,
    );
  }
  if (namedOps !== null) return { httpPort, opsPort: namedOps, pairBound: false };
  return { httpPort, opsPort: i.deriveOps(), pairBound: false };
}

/**
 * The ports `flair agent stamp-home` and `flair principal add` address
 * (flair#2474). Each command talks to an ops API (stamp-home's roster read and
 * read-backs; principal add's stored-home reads and its insert) AND sends its
 * guarded PATCH to the Agent resource on the HTTP port. Resolving the two
 * INDEPENDENTLY — `resolveOpsPort(opts)` and `resolveHttpPort(opts)` — let
 * `--ops-port` name one instance and `--port` another, so the read landed on the
 * first and the write on the second.
 *
 * The configured pair is what the instance's config records: Harper's config in
 * its data directory records `http.port` and `operationsApi.network.port`; for
 * the default install, `~/.flair/config.yaml`'s `port`/`opsPort` supplies a side
 * Harper's config does not record. The pairing rule is
 * {@link decideAgentHomeTarget}: a port that matches its side of a COMPLETE
 * configured pair binds the other to that pair; a target with only ONE port
 * named is refused when no complete configured pair is resolved; two ports the
 * caller names that match neither side of a complete pair (or any two named
 * ports when there is no complete pair) are used as given, without
 * verification. Every refusal is `ambiguous_instance_target`.
 */
export function resolveAgentHomeTarget(opts: { port?: string | number; opsPort?: string | number; dataDir?: string }, httpPortOverride?: number): AgentHomeTarget {
  // `flair doctor` probes the port it actually reached (a PID-discovered
  // `effectivePort` can differ from the configured one), so it passes that port
  // here; every other caller lets the resolver resolve it. When neither port is
  // named and the config records no complete pair, `deriveOps` takes THIS port
  // as the base for its port-minus-one default, so the fallback matches the
  // port doctor reached rather than the configured one (flair#2562).
  const httpPort = httpPortOverride ?? resolveHttpPort(opts);
  const dataDir = instanceDataDir(opts);
  const fromHarper = harperPortValue(readHarperConfig(dataDir)?.operationsApi?.network?.port);
  const configuredOps = fromHarper ?? (isDefaultDataDir(dataDir) ? readOpsPortFromConfig() : null);
  const configuredHttp = readPortFromHarperConfig(dataDir) ?? (isDefaultDataDir(dataDir) ? readPortFromConfig() : null);
  let namedOps: number | null = null;
  if (opts.opsPort !== undefined && opts.opsPort !== null) {
    const n = Number(opts.opsPort);
    if (!(Number.isInteger(n) && n >= 1 && n <= 65535)) {
      // An invalid --ops-port is refused by resolveOpsPort, which exits.
      return { httpPort, opsPort: resolveOpsPort(opts), pairBound: false };
    }
    namedOps = n;
  } else if (process.env.FLAIR_OPS_PORT) {
    const n = Number(process.env.FLAIR_OPS_PORT);
    namedOps = Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
  }
  return decideAgentHomeTarget({
    httpPort,
    httpNamed: namedHttpPort(opts) !== null,
    namedOps,
    configuredHttp,
    configuredOps,
    deriveOps: () => resolveOpsPort(opts, httpPort),
  });
}

/**
 * The remedy `flair doctor` prints when it cannot establish the pair check
 * between the HTTP port it probed and the ops endpoint (flair#2483): select the
 * actual instance's ports, or correct that instance's configuration and restart
 * it. Recording a pair that merely matches is not a remedy: configured ports
 * are not proof of the live process.
 */
export const DOCTOR_ROSTER_TARGET_REMEDY =
  "Pass --port with the HTTP port of the instance to inspect, and unset FLAIR_OPS_PORT or set it to that instance's ops port; "
  + "if that instance's configuration records ports it does not serve, correct its configuration and restart it.";

/**
 * The remedy `flair doctor` prints when the ops endpoint refuses its admin
 * credential, so the configuration check could not run (flair#2483).
 */
export const DOCTOR_ROSTER_CREDENTIAL_REMEDY =
  "Check that the admin credential doctor reads (FLAIR_ADMIN_USER, and FLAIR_ADMIN_PASS or ~/.flair/admin-pass) "
  + "is the probed instance's, and unset or correct FLAIR_OPS_PORT if it is set.";

/** Whether `flair doctor` may read the probed instance over the ops API, and from which ops endpoint. */
export type DoctorRosterTargetDecision =
  | { kind: "run"; opsPort: number }
  /** `credentialRefused`: the ops endpoint refused the admin credential (HTTP 401/403), so the pair was never checked. */
  | { kind: "not-run"; reason: string; remedy: string; credentialRefused?: true };

/**
 * The candidate ops endpoint for `flair doctor`'s instance reads (flair#2483,
 * #2520), picked by {@link resolveAgentHomeTarget}'s pairing rule
 * (flair#2474/#2491) against the HTTP port doctor actually probed.
 *
 * This only picks the candidate: the pairing rule works from config and named
 * ports and cannot show which instance an ops port addresses — it DELIBERATELY
 * trusts two ports the caller names. Doctor therefore checks the candidate
 * before the reads ({@link verifyDoctorRosterInstance}). A refusal here (a
 * probed port that conflicts with the configured pair, or exactly one port
 * named with no complete pair to complete it) is likewise NOT RUN, naming the
 * reason and the remedy.
 */
export function resolveDoctorRosterTarget(
  opts: { port?: string | number; opsPort?: string | number; dataDir?: string },
  probedHttpPort?: number,
): DoctorRosterTargetDecision {
  try {
    return { kind: "run", opsPort: resolveAgentHomeTarget(opts, probedHttpPort).opsPort };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // The resolver's refusal ends with the stamp-home-shaped remedy; doctor has
    // no --ops-port flag, so drop it and let the caller print doctor's own.
    const reason = message.endsWith(INSTANCE_TARGET_REMEDY)
      ? message.slice(0, -INSTANCE_TARGET_REMEDY.length).trimEnd()
      : message;
    return { kind: "not-run", reason, remedy: DOCTOR_ROSTER_TARGET_REMEDY };
  }
}

/**
 * Whether the candidate ops endpoint pairs with the HTTP port doctor probed
 * (flair#2483). `proof` is {@link proveLocalInstancePair}'s answer for
 * `opsPort`, the check the local delete paths use
 * (src/lib/local-delete-instance.ts): the configuration records `opsPort` as
 * its ops port and an HTTP port bound on loopback or on all interfaces, and the
 * OS listener table shows one process listening on both, with a recognized
 * Harper command line and the same pid and start time on two reads. This
 * decides `run` only when that configured HTTP port is `probedHttpPort`. An unproven
 * pair, or a proven one naming another HTTP port, is `not-run`, with the
 * proof's own remedy when it carries one.
 */
export function decideDoctorRosterPair(
  opsPort: number,
  probedHttpPort: number,
  proof: LocalInstancePairProof,
): DoctorRosterTargetDecision {
  if (proof.kind === "unproven") {
    const credentialRefused = proof.status === 401 || proof.status === 403;
    return {
      kind: "not-run",
      reason: `the ops endpoint on port ${opsPort} did not prove a live HTTP/ops pair (${proof.detail}), so this check cannot be established for the probed HTTP port ${probedHttpPort}`,
      remedy: proof.remedy ?? (credentialRefused ? DOCTOR_ROSTER_CREDENTIAL_REMEDY : DOCTOR_ROSTER_TARGET_REMEDY),
      ...(credentialRefused ? { credentialRefused: true as const } : {}),
    };
  }
  if (proof.httpPort !== probedHttpPort) {
    return {
      kind: "not-run",
      reason: `the configured HTTP/ops pair does not match: the ops endpoint on port ${opsPort} is configured with HTTP port ${proof.httpPort}, not the probed HTTP port ${probedHttpPort}, so this check cannot be established`,
      remedy: DOCTOR_ROSTER_TARGET_REMEDY,
    };
  }
  return { kind: "run", opsPort };
}

/**
 * The instance-identity comparison behind doctor's instance reads
 * (flair#2483), applied only after {@link decideDoctorRosterPair} decided
 * `run`. When the probed HTTP port and the ops endpoint each report one
 * `flair.Instance` id and the two differ, they are two instances: `not-run`.
 * Every other identity outcome (equal ids, no row on either side as on a fresh
 * install, several rows, or an unread table) leaves the pair check's `run`
 * standing.
 */
export function decideDoctorRosterIdentity(opsPort: number, pair: ProbedPairIdentity): DoctorRosterTargetDecision {
  if (pair.kind === "different") {
    return {
      kind: "not-run",
      reason: `the ops endpoint on port ${opsPort} is configured with the probed HTTP port, but the two report different instance identities, so they are not one instance`,
      remedy: DOCTOR_ROSTER_TARGET_REMEDY,
    };
  }
  return { kind: "run", opsPort };
}

/**
 * The ops endpoint `flair doctor` may read the probed instance from, or a
 * refusal naming why it may not (flair#2483).
 *
 * 1. Picks the candidate with {@link resolveDoctorRosterTarget} against the HTTP
 *    port doctor actually probed (a PID-discovered port included).
 * 2. Asks the candidate for its configuration ({@link proveLocalInstancePair},
 *    the check the local delete paths use) and requires it to record the
 *    candidate as its ops port and the probed port as its HTTP port, bound on
 *    loopback or on all interfaces, with the OS listener table showing one
 *    process listening on both, with a recognized Harper command line and the
 *    same pid and start time on two reads ({@link decideDoctorRosterPair}). No
 *    Instance row is needed, so a fresh install passes.
 * 3. Only then compares the instance identities both endpoints report
 *    ({@link decideDoctorRosterIdentity}): two different single ids refuse.
 *
 * Any `not-run` means doctor reports the sections that use this answer NOT
 * RUN, and their diagnostic reads do not run: all four section reads, unless a
 * `--fix` step that may have changed the serving process made the roster and
 * home sections ask again (the answer describes the process serving the probed
 * port when it was taken). Doctor also derives from it whether its later
 * diagnostic requests to the probed HTTP port may be sent (flair#2526); the
 * pair proof (step 2) precedes any credentialed HTTP request, and step 3's
 * Basic identity read on the HTTP port follows only a proven pair. Reaching a
 * `not-run` may itself have read the candidate's configuration (step 2) and
 * both endpoints' instance identities (step 3).
 * Step 2 sees only the listeners this CLI can see: one outside that view
 * (another network namespace or container, or a user this CLI may not
 * inspect), or a port held by a forwarder whose command line does not match
 * Harper's, is NOT RUN; step 3 adds a
 * check only when both endpoints have exactly one Instance row.
 */
export async function verifyDoctorRosterInstance(
  opts: { port?: string | number; opsPort?: string | number; dataDir?: string },
  probedHttpPort: number,
  adminPass: string,
): Promise<DoctorRosterTargetDecision> {
  const candidate = resolveDoctorRosterTarget(opts, probedHttpPort);
  if (candidate.kind === "not-run") return candidate;
  const adminUser = resolveAdminUser(undefined);
  const authorization = `Basic ${Buffer.from(`${adminUser}:${adminPass}`).toString("base64")}`;
  const configured = decideDoctorRosterPair(
    candidate.opsPort,
    probedHttpPort,
    await proveLocalInstancePair(candidate.opsPort, authorization),
  );
  if (configured.kind === "not-run") return configured;
  const [httpIdentity, opsIdentity] = await Promise.all([
    readHttpInstanceIdentity(`http://127.0.0.1:${probedHttpPort}`, adminUser, adminPass),
    resolveTargetInstanceIdentity(agentHomeEndpoint(candidate.opsPort, adminUser, adminPass)),
  ]);
  return decideDoctorRosterIdentity(candidate.opsPort, decideProbedPairIdentity(httpIdentity, opsIdentity));
}

// Ops API bind-host resolution (flair#670, #863): --ops-bind flag >
// FLAIR_OPS_BIND env > persisted `opsBind` in ~/.flair/config.yaml > loopback
// default. This is the escape hatch — deployments that genuinely need remote
// ops access (multi-host / Fabric) pass an explicit wider address (e.g.
// `--ops-bind 0.0.0.0`) to opt back in; everything else gets the loopback-only
// single-host default.
//
// The config-file rung (flair#863) is what makes `--ops-bind` durable. Every
// Harper spawn re-asserts the bind (see opsNetworkPortValue's doc comment for
// why it MUST), and those spawns happen in `flair start` / `flair restart` /
// `flair upgrade`, none of which take an `--ops-bind` flag. Without a
// flair-owned persisted value, a one-off `flair init --ops-bind 0.0.0.0` would
// be silently reverted to the loopback default by the very next restart — the
// widening case would be as broken as the narrowing one. Mirrors
// resolveOpsPort's config rung.
export function resolveOpsBindHostFrom(
  flag: string | undefined | null,
  envBind: string | undefined | null,
  configuredBind: string | undefined | null,
): string {
  if (flag !== undefined && flag !== null && String(flag).trim() !== "") return String(flag).trim();
  if (envBind && envBind.trim() !== "") return envBind.trim();
  if (configuredBind && configuredBind.trim() !== "") return configuredBind.trim();
  return DEFAULT_OPS_BIND_HOST;
}

function resolveOpsBindHost(opts: { opsBind?: string }): string {
  return resolveOpsBindHostFrom(opts.opsBind, process.env.FLAIR_OPS_BIND, readOpsBindFromConfig());
}

// HTTP bind-host resolution (ops-nv9d slice 2): --http-bind flag >
// FLAIR_HTTP_BIND env > persisted `httpBind` in ~/.flair/config.yaml > loopback
// default. Mirrors the ops-API escape hatch (resolveOpsBindHostFrom) so the two
// binds cannot drift in how a deliberate widening is recorded, with ONE
// deliberate difference: the ops resolver accepts an arbitrary string (Harper
// parses whatever it can from `host:port`), while this one VALIDATES. The value
// is built through `httpBind()`, which refuses any host that does not guarantee
// IPv4-loopback reachability — a specific non-loopback host or an IPv6-only
// loopback would leave every hardcoded `127.0.0.1` self-call pointing at a dead
// port while the bind itself looked fine. Widening is still available, but only
// to a wildcard.
//
// The config-file rung is what makes `--http-bind` durable: every Harper spawn
// re-asserts the bind, and those spawns happen in `flair start` / `restart` /
// `upgrade`, none of which take an `--http-bind` flag.
export function resolveHttpBindHostFrom(
  flag: string | undefined | null,
  envBind: string | undefined | null,
  configuredBind: string | undefined | null,
): string | null {
  if (flag !== undefined && flag !== null && String(flag).trim() !== "") return String(flag).trim();
  if (envBind && envBind.trim() !== "") return envBind.trim();
  if (configuredBind && configuredBind.trim() !== "") return configuredBind.trim();
  return null;
}

function resolveHttpBindHost(opts: { httpBind?: string }): string {
  return resolveHttpBindHostFrom(opts.httpBind, process.env.FLAIR_HTTP_BIND, readHttpBindFromConfig())
    ?? DEFAULT_HTTP_BIND_HOST;
}

/**
 * The validated HTTP bind (host-qualified string + its two halves) for a spawn
 * env, a launchd plist, or a `HARPER_SET_CONFIG` payload. Throws
 * `UnreachableHttpBindHostError` for a host outside {loopback, wildcard}; the
 * caller must refuse before writing anything.
 */
export function resolveHttpBindFor(port: number, opts: { httpBind?: string }): HarperHttpBind {
  return httpBind(resolveHttpBindHost(opts), port);
}

/**
 * The one place that renders Harper's `operationsApi.network.port` value
 * (flair#863). Used by both the HARPER_SET_CONFIG block
 * (buildOperationsApiConfig) and every `OPERATIONSAPI_NETWORK_PORT` env var
 * flair sets, so the two can never disagree about whether the bind host is
 * present.
 *
 * Why every spawn has to carry the host-qualified form, not a bare number:
 * Harper's HARPER_SET_CONFIG handling (harper
 * config/harperConfigEnvVars.ts) records, for each key it force-sets, the
 * value that key had BEFORE the force — `state.originalValues` in
 * `<rootPath>/backup/.harper-config-state.json` — and on the next boot where
 * HARPER_SET_CONFIG is absent, `cleanupRemovedEnvVar` RESTORES those
 * originals into harper-config.yaml. So a bare `OPERATIONSAPI_NETWORK_PORT`
 * anywhere in flair's spawn chain doesn't just lose on that boot: it is
 * latched as the "original" and silently re-widens the bind to all interfaces
 * on the first later boot that omits HARPER_SET_CONFIG. That is exactly what
 * `flair restart` / `flair upgrade` do on the non-launchd path.
 */
export function opsNetworkPortValue(opsBindHost: string, opsPort: number | string): string {
  return `${opsBindHost}:${opsPort}`;
}

/**
 * Build the `operationsApi` block for Harper's HARPER_SET_CONFIG (flair#670).
 *
 * `network.port` uses Harper's "host:port" string form — Harper's server
 * bootstrap (harper dist/server/threads/threadServer.js,
 * listenOnPorts/listenOnPortsBun) splits a config port value on its last
 * `:` into an explicit bind host + port when present, and falls back to
 * binding all interfaces (0.0.0.0 / ::) when given a bare number. A colon-free
 * numeric port is exactly the pre-#670 behavior (all-interfaces); prefixing
 * it with a host is the only config-level way to narrow the bind.
 *
 * `domainSocket` lives under `network` per Harper's own config schema
 * (harper/config-root.schema.json → properties.operationsApi
 * .properties.network.properties.domainSocket, and
 * dist/validation/configValidator.js's `operationsApi.network.domainSocket`
 * Joi path) — nested here, not as a sibling of `network`.
 */
export function buildOperationsApiConfig(
  opsPort: number,
  opsSocket: string,
  opsBindHost: string,
): { network: { port: string; cors: boolean; domainSocket: string } } {
  return {
    network: { port: opsNetworkPortValue(opsBindHost, opsPort), cors: true, domainSocket: opsSocket },
  };
}

// MQTT_DISABLED_CONFIG — the Harper `mqtt` section with every MQTT listener
// off — lives in src/lib/mqtt-config.ts, shared with the component-deployment
// channel (src/deploy.ts) and `flair doctor`.

/**
 * Build the flair-owned environment overrides for a DIRECT (non-launchd)
 * Harper spawn (flair#863) — shared by `flair start`'s fallback path and
 * startFlairProcess() (which backs `flair restart` and `flair upgrade`).
 * Callers spread this over `process.env`.
 *
 * These two sites used to build the env inline and had drifted: `start` set a
 * host-qualified OPERATIONSAPI_NETWORK_PORT, `startFlairProcess` set none at
 * all. Neither path sets HARPER_SET_CONFIG, and Harper restores the
 * pre-SET_CONFIG original for every key SET_CONFIG had forced whenever that
 * variable is absent — so the site that omitted the var silently re-widened
 * the ops API to all interfaces on every restart/upgrade, and persisted it.
 * One builder means the next spawn site cannot reintroduce that gap.
 *
 * MQTT (flair#1586): the direct-spawn path re-asserts the mqtt disable via the
 * individual MQTT_* env vars (the same channel as OPERATIONSAPI_NETWORK_PORT /
 * HTTP_PORT) rather than HARPER_SET_CONFIG, so it cannot reintroduce the
 * SET_CONFIG drift/restore gap. "null" casts to a null port (Harper's
 * castConfigValue), which passes config validation (portConstraints
 * `.empty(null)`) and is falsy, so Harper's mqtt component (server/mqtt.ts
 * `if (port || securePort)`) binds neither the TCP (1883) nor TLS (8883)
 * listener, and MQTT_WEBSOCKET=false turns off the WebSocket upgrade path.
 *
 * Deliberately omits HDB_ADMIN_PASSWORD when no password is in hand: an empty
 * string would strip Harper's auth on an existing install.
 */
export function buildDirectSpawnEnv(opts: {
  dataDir: string;
  modelsDir: string;
  httpPort: number;
  /** HTTP bind host (ops-nv9d slice 2). Defaults to 127.0.0.1; a wildcard widens for the self-calls that hardcode IPv4 loopback. */
  httpBindHost?: string;
  opsPort: number;
  opsBindHost: string;
  adminUser: string;
  adminPass?: string;
}): Record<string, string> {
  const env: Record<string, string> = {
    ROOTPATH: opts.dataDir,
    // The embedding backend self-registers in-process at boot
    // (resources/embeddings-boot.ts); this only tells it where the model lives.
    FLAIR_MODELS_DIR: opts.modelsDir,
    DEFAULTS_MODE: "dev",
    HDB_ADMIN_USERNAME: opts.adminUser,
    // Host-qualified through the ONE bind constructor (ops-nv9d slice 2). A bare
    // number here would bind all interfaces, which is exactly the widening this
    // slice removes; qualification is what narrows it. The value is the same
    // shape the consumers parse (slice 1). Refuses a host that cannot reach
    // IPv4 loopback rather than silently producing an unreachable bind.
    HTTP_PORT: httpBind(opts.httpBindHost, opts.httpPort).bindValue,
    OPERATIONSAPI_NETWORK_PORT: opsNetworkPortValue(opts.opsBindHost, opts.opsPort),
    // flair#1586: fully disable the MQTT broker (Flair does not use it). "null"
    // casts to a null port (Harper's castConfigValue), which passes config
    // validation (portConstraints `.empty(null)`) and is falsy, so Harper binds
    // neither the TCP (1883) nor TLS (8883) listener; MQTT_WEBSOCKET=false turns
    // off the WebSocket upgrade path.
    MQTT_NETWORK_PORT: "null",
    MQTT_NETWORK_SECUREPORT: "null",
    MQTT_WEBSOCKET: "false",
    LOCAL_STUDIO: "false",
    THREADS_DEBUG: "false",
    // flair#905 / lrf5: Harper's forceDowngradePrompt reads CONFIRM_DOWNGRADE
    // from the environment (via the `prompt` npm package's assignCmdEnvVariables
    // override). Under launchd/systemd stdin is not a TTY, so the prompt gets
    // EOF and Harper exits 0 without starting — leaving the instance DOWN with
    // no error. Setting this to "yes" makes the prompt non-interactive: Harper
    // proceeds without blocking, which is the correct default for a managed
    // restart where the operator already chose to proceed.
    CONFIRM_DOWNGRADE: "yes",
  };
  if (opts.adminPass) env.HDB_ADMIN_PASSWORD = opts.adminPass;
  return env;
}

/**
 * Harper config env vars that outrank the individual bind vars. Harper filters
 * its env/argv against `HARPER_SET_CONFIG` before applying anything
 * (`filterArgsAgainstRuntimeConfig`), and `http.port` is a key flair's own
 * SET_CONFIG names — so an ambient `HARPER_SET_CONFIG` left in `process.env`
 * would DROP the qualified `HTTP_PORT` the direct-spawn path writes, bind the
 * port wide, and leave every bind assertion green.
 */
export const HARPER_CONFIG_ENV_VARS = ["HARPER_DEFAULT_CONFIG", "HARPER_CONFIG", "HARPER_SET_CONFIG"] as const;

/**
 * A CLOSED direct-spawn environment: `base` with every Harper config env var
 * removed, then `overrides` applied. It removes HARPER_DEFAULT_CONFIG,
 * HARPER_CONFIG and HARPER_SET_CONFIG, and DEV_MODE in any case (Harper reads
 * process.env.DEV_MODE, which opens its inspector; env names are
 * case-insensitive on Windows). The direct-spawn paths (for example
 * `flair start`'s fallback, `restart`, `upgrade`, and recovery after a failed
 * doctor repair or migration) do not set `HARPER_SET_CONFIG` themselves and
 * their whole contract is the INDIVIDUAL vars — so an inherited SET_CONFIG from
 * the operator's shell must not survive into the spawn and outrank them. (The
 * `init` install path DOES set SET_CONFIG deliberately and does not use this.)
 */
export function closedDirectSpawnEnv(
  base: NodeJS.ProcessEnv,
  overrides: Record<string, string>,
): Record<string, string> {
  const env = { ...(base as Record<string, string>) };
  for (const key of Object.keys(env)) {
    const upperKey = key.toUpperCase();
    if (HARPER_CONFIG_ENV_VARS.includes(upperKey as (typeof HARPER_CONFIG_ENV_VARS)[number]) || upperKey === "DEV_MODE") {
      delete env[key];
    }
  }
  return { ...env, ...overrides };
}

// detectOpsApiAllInterfacesBind now lives in src/lib/ops-api-bind.ts so
// `flair doctor` and `flair status` share one decision (flair#852). Re-exported
// at the bottom of this file to preserve the public CLI module surface.

/**
 * Decide the source `flair init` should use for the admin password
 * (flair#827 + flair#837). Implementation lives in `src/lib/init-admin-pass.ts`
 * so the persisted-user / rotate / refuse branches stay strictly typed and
 * unit-tested without expanding this file. Re-exported here so existing
 * imports of the CLI module surface keep working.
 */
export {
  resolveInitAdminPasswordSource,
  detectPersistedAdminUser,
  initAdminPassRefusalMessage,
  adminPassDesyncFinding,
  rotateAdminPasswordViaOpsSocket,
  prepareAdminPasswordRotate,
  formatAdminPasswordRotatePreflight,
  assertExplicitAdminPasswordRotate,
  assertOwnerOnlyOpsSocket,
  isOwnerOnlyOpsSocketPosture,
  callOpsSocket,
  waitForOpsSocketReady,
  executeAdminPasswordRotate,
  probeOpsSocketAccepting,
  INIT_RESET_ADMIN_PASS_COMMAND,
  INIT_ADMIN_PASS_FILE_COMMAND,
  INIT_STOP_FOREIGN_COMMAND,
  ADMIN_PASS_DESYNC_REMEDY,
} from "./lib/init-admin-pass.js";
export type {
  InitAdminPasswordDecision,
  InitAdminPasswordContext,
  InitAdminPasswordRefuseReason,
} from "./lib/init-admin-pass.js";

// ─── Ops-socket permission posture (flair#763) ─────────────────────────────────
//
// The ops API domain socket (dataDir/operations-server) is protected by a
// two-layer posture, with the socket's IMMEDIATE PARENT DIRECTORY as the
// primary, load-bearing gate (resolved from the socket path — never a
// hardcoded ~/.flair, so custom --data-dir installs get the same gate):
//
//   FLAIR_SOCKET_GROUP unset → parent dir 0700, socket 0600 (owner-only).
//   FLAIR_SOCKET_GROUP set    → parent dir 0750 (owner+group traverse — else
//                               the group grant is unreachable behind the dir
//                               gate), socket 0660 + chgrp to that group.
//
// The two layers move in lockstep BOTH directions: a later UNSET returns the
// dir to 0700 and the socket to 0600. The directory gate is race-free
// (checked on every connect(2) traversal), umask-independent (explicit
// chmod), and cross-platform (VFS-level, unlike socket-file permission
// enforcement on connect(2) which varies across BSD lineage); the socket-file
// mode is defense-in-depth within it. Split from #670 (network bind shipped
// in #762); same local-admin-surface axis as #654 (authorizeLocal off).

/** Group names allowed for FLAIR_SOCKET_GROUP — validated BEFORE existence
 *  resolution (Sherlock #763): rejects path-traversal / whitespace / any
 *  weird-but-"valid" name before it reaches getgrnam/chgrp. */
export const SOCKET_GROUP_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9._-]*$/;

export function isValidSocketGroupName(name: string): boolean {
  return SOCKET_GROUP_NAME_RE.test(name);
}

/** System groups broad enough that opting the ops socket into them silently
 *  grants access to a wide set of accounts (macOS `staff` = every human user
 *  on the box). Not a gate — a warning (Sherlock #763). */
const BROAD_SYSTEM_GROUPS = new Set(["staff", "wheel", "users", "admin", "everyone", "adm"]);

/** The posture (parent-dir + socket file modes) for a given FLAIR_SOCKET_GROUP
 *  value. Pure — the single source of truth for the two lockstep states. */
export function resolveSocketPosture(group: string | undefined | null): {
  dirMode: number;
  socketMode: number;
  group: string | null;
} {
  const g = (group ?? "").trim();
  if (g.length > 0) return { dirMode: 0o750, socketMode: 0o660, group: g };
  return { dirMode: 0o700, socketMode: 0o600, group: null };
}

export interface OpsSocketPostureFs {
  chmodSync(path: string, mode: number): void;
  statSync(path: string): { mode: number; uid: number; gid: number };
  existsSync(path: string): boolean;
  chownSync(path: string, uid: number, gid: number): void;
}

const NODE_SOCKET_FS: OpsSocketPostureFs = {
  chmodSync,
  statSync: (p) => {
    const s = statSync(p);
    return { mode: s.mode, uid: s.uid, gid: s.gid };
  },
  existsSync,
  chownSync,
};

/** Resolve a group NAME to its numeric gid, cross-platform, or null if the
 *  group does not exist. Uses execFileSync (arg vector — no shell) and the
 *  name is regex-validated by the caller before it gets here. */
function resolveGroupGid(name: string): number | null {
  try {
    if (process.platform === "darwin") {
      // dscl reads Directory Services (macOS groups don't live in /etc/group).
      const out = execFileSync("dscl", [".", "-read", `/Groups/${name}`, "PrimaryGroupID"], {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      const m = out.match(/PrimaryGroupID:\s*(\d+)/);
      return m ? Number(m[1]) : null;
    }
    // Linux / other POSIX: getent resolves NSS (files, LDAP, …).
    const out = execFileSync("getent", ["group", name], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const parts = out.trim().split(":");
    return parts.length >= 3 && parts[2] !== "" ? Number(parts[2]) : null;
  } catch {
    return null; // command failed / group not found → treated as missing
  }
}

export interface ApplyOpsSocketPostureOptions {
  socketPath: string;
  group?: string | null;
  fs?: OpsSocketPostureFs;
  resolveGid?: (name: string) => number | null;
}

export interface OpsSocketPostureResult {
  dirMode: number;
  socketMode: number;
  group: string | null;
  gid: number | null;
  dirApplied: boolean;
  socketApplied: boolean; // false when the socket didn't exist yet (pre-boot)
  broadGroup: boolean;
}

/**
 * Apply the ops-socket permission posture (flair#763). Idempotent: safe to
 * call before Harper spawns (dir gate only — socket not present yet) and again
 * after the socket appears (socket mode + optional chgrp). fs and resolveGid
 * are injectable for unit tests (temp dirs / mocked group resolution).
 *
 * Fail-closed: an invalid OR missing FLAIR_SOCKET_GROUP is a hard error — NEVER
 * a silent fallback to 0600. The group name is regex-validated BEFORE
 * existence resolution.
 */
export function applyOpsSocketPosture(opts: ApplyOpsSocketPostureOptions): OpsSocketPostureResult {
  const fs = opts.fs ?? NODE_SOCKET_FS;
  const resolveGid = opts.resolveGid ?? resolveGroupGid;
  const posture = resolveSocketPosture(opts.group);

  let gid: number | null = null;
  let broadGroup = false;
  if (posture.group !== null) {
    if (!isValidSocketGroupName(posture.group)) {
      throw new Error(
        `Invalid FLAIR_SOCKET_GROUP '${posture.group}': group names must match ${SOCKET_GROUP_NAME_RE.source}.`,
      );
    }
    gid = resolveGid(posture.group);
    if (gid === null) {
      throw new Error(
        `FLAIR_SOCKET_GROUP '${posture.group}' does not exist on this system. ` +
          `Create the group first, or unset FLAIR_SOCKET_GROUP to use the owner-only default (dir 0700 / socket 0600).`,
      );
    }
    broadGroup = BROAD_SYSTEM_GROUPS.has(posture.group);
  }

  const parentDir = dirname(opts.socketPath);
  // Directory gate — the race-free primary control. Applied whether or not the
  // socket exists yet, so it is in place BEFORE Harper creates the socket.
  fs.chmodSync(parentDir, posture.dirMode);

  // Socket file: defense-in-depth mode + optional chgrp — only once it exists.
  let socketApplied = false;
  if (fs.existsSync(opts.socketPath)) {
    fs.chmodSync(opts.socketPath, posture.socketMode);
    // Darwin: Node chmodSync on a unix socket can report success while
    // stat still shows 0777 & ~umask. `/bin/chmod` is the same tool the
    // operator would use; only on the real fs (tests inject FakeFs).
    if (fs === NODE_SOCKET_FS) {
      enforceSocketMode(opts.socketPath, posture.socketMode);
    }
    if (gid !== null) {
      const st = fs.statSync(opts.socketPath);
      try {
        // uid unchanged (we own it); only the group moves.
        fs.chownSync(opts.socketPath, st.uid, gid);
      } catch (err: any) {
        throw new Error(
          `Failed to chgrp the ops socket to group '${posture.group}' (gid ${gid}): ${err?.code ?? err?.message ?? err}. ` +
            `chgrp requires membership in the target group — join '${posture.group}' or pick a different FLAIR_SOCKET_GROUP.`,
        );
      }
    }
    socketApplied = true;
  }

  return {
    dirMode: posture.dirMode,
    socketMode: posture.socketMode,
    group: posture.group,
    gid,
    dirApplied: true,
    socketApplied,
    broadGroup,
  };
}

/** If Node chmodSync did not stick (Darwin unix sockets), use /bin/chmod. */
function enforceSocketMode(path: string, mode: number): void {
  const wanted = mode & 0o777;
  const got = statSync(path).mode & 0o777;
  if (got === wanted) return;
  execFileSync("chmod", [wanted.toString(8).padStart(3, "0"), path], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * Resolve + apply the ops-socket posture for a data dir, with the right
 * fatal-vs-warn handling. A broken FLAIR_SOCKET_GROUP opt-in is a hard error
 * (fail closed, no silent fallback); a failure of the owner-only default is
 * non-fatal defense-in-depth (warn — the dir gate remains the load-bearing
 * control). Returns the applied posture, or null on a non-fatal default-path
 * failure. The socket path is derived from dataDir so a --data-dir install is
 * gated at its own root, never a hardcoded ~/.flair.
 */
function readyOpsSocketPosture(dataDir: string): OpsSocketPostureResult | null {
  const socketPath = join(dataDir, "operations-server");
  const group = process.env.FLAIR_SOCKET_GROUP;
  const optedIn = !!(group && group.trim().length > 0);
  try {
    const res = applyOpsSocketPosture({ socketPath, group });
    if (res.broadGroup) {
      console.error(
        `warning: FLAIR_SOCKET_GROUP='${res.group}' is a broad system group — every member gets ops-socket access. Prefer a dedicated group.`,
      );
    }
    return res;
  } catch (err: any) {
    if (optedIn) throw err; // opt-in misconfiguration — fail closed
    console.error(
      `warning: could not tighten ops-socket permissions (${err?.message ?? err}); ` +
        `the ${dataDir} directory gate remains the primary control.`,
    );
    return null;
  }
}

/** How long the first-start path waits for Harper to create operations-server. */
export const OPS_SOCKET_AFTER_START_TIMEOUT_MS = 10_000;
const OPS_SOCKET_AFTER_START_POLL_MS = 50;

export interface ReadyOpsSocketPostureAfterStartOptions {
  timeoutMs?: number;
  pollMs?: number;
  /** After the wanted mode is observed, keep watching this long for a replace. */
  holdMs?: number;
  /** Socket mtime older than this is leftover; unlink and wait for Harper. */
  notBeforeMs?: number;
  /** True when a process is accepting on the socket (not a dead leftover). */
  isLive?: (path: string) => boolean | Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  exists?: (path: string) => boolean;
  ready?: (dataDir: string) => OpsSocketPostureResult | null;
  stat?: (path: string) => { mode: number; ino: number; mtimeMs: number } | null;
  unlink?: (path: string) => void;
}

const OPS_SOCKET_AFTER_START_HOLD_MS = 500;

function statOpsSocket(path: string): { mode: number; ino: number; mtimeMs: number } | null {
  try {
    const s = statSync(path);
    return { mode: s.mode & 0o777, ino: s.ino, mtimeMs: s.mtimeMs };
  } catch {
    return null;
  }
}

/**
 * Drop `operations-server` while no process owns it (after the adopt stop,
 * before launchd load). Darwin #1704: chmod on the leftover inode never
 * became 0600 (`9413a80` burned the 10s wait, test still saw 0755). Harper
 * bind()s a new file; the helper must wait for that one.
 */
export function unlinkStaleOpsSocket(dataDir: string): void {
  try {
    unlinkSync(join(dataDir, "operations-server"));
  } catch {
    /* ENOENT or busy — helper waits for a post-bounce inode */
  }
}

/** True when something is accepting on `path` (dead leftover → false). */
export function probeOpsSocketListening(
  socketPath: string,
  timeoutMs = 250,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      sock.removeAllListeners();
      sock.destroy();
      resolve(ok);
    };
    const sock = createConnection(socketPath);
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
    sock.once("timeout", () => finish(false));
  });
}

/**
 * Apply the ops-socket posture after a start that did not go through
 * `waitForHealth` in this process (the launchd adopt/regenerate bounce).
 *
 * Darwin adopt CI on #1704 measured two races:
 *   1. HTTP can answer before Harper bind()s `operations-server`.
 *   2. A leftover socket from the pre-adopt direct process makes
 *      exists() true immediately; chmod'ing that inode is wasted —
 *      Harper unlinks and bind()s a new file at 0777 & ~umask (0755
 *      on the canary host). `76a9a15` hit (2): dir 0700, socket 0755.
 *
 * Keep applying while the socket exists until the wanted mode *holds*
 * for `holdMs` (Harper replacing the file during the hold restarts it).
 * A socket older than `notBeforeMs` is leftover — unlink it, do not chmod it.
 * A path that exists but is not accepting connections is leftover too
 * (`b381b5b` Darwin: chmod'd a dead inode to 0600, held 500ms, returned;
 * Harper then bind()d 0755).
 */
export async function readyOpsSocketPostureAfterStart(
  dataDir: string,
  opts: ReadyOpsSocketPostureAfterStartOptions = {},
): Promise<OpsSocketPostureResult | null> {
  const socketPath = join(dataDir, "operations-server");
  const timeoutMs = opts.timeoutMs ?? OPS_SOCKET_AFTER_START_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? OPS_SOCKET_AFTER_START_POLL_MS;
  const holdMs = opts.holdMs ?? OPS_SOCKET_AFTER_START_HOLD_MS;
  const notBeforeMs = opts.notBeforeMs;
  const sleep = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const exists = opts.exists ?? existsSync;
  const ready = opts.ready ?? readyOpsSocketPosture;
  const stat = opts.stat ?? statOpsSocket;
  const unlink = opts.unlink ?? ((p: string) => { try { unlinkSync(p); } catch { /* leftover busy */ } });
  const isLive = opts.isLive ?? ((p: string) => probeOpsSocketListening(p));
  const wanted = resolveSocketPosture(process.env.FLAIR_SOCKET_GROUP).socketMode;

  ready(dataDir); // dir gate now — the live socket may not exist yet
  const deadline = Date.now() + timeoutMs;
  let last: OpsSocketPostureResult | null = null;

  while (Date.now() < deadline) {
    if (exists(socketPath)) {
      const seen = stat(socketPath);
      const live = await isLive(socketPath);
      if (!live || (seen && notBeforeMs != null && seen.mtimeMs < notBeforeMs)) {
        unlink(socketPath);
        await sleep(pollMs);
        continue;
      }
      last = ready(dataDir);
      const applied = stat(socketPath);
      if (applied && applied.mode === wanted) {
        const holdDeadline = Date.now() + holdMs;
        let held = true;
        while (Date.now() < holdDeadline) {
          await sleep(pollMs);
          const now = exists(socketPath) ? stat(socketPath) : null;
          const stillLive = now ? await isLive(socketPath) : false;
          if (!now || now.mode !== wanted || !stillLive || (notBeforeMs != null && now.mtimeMs < notBeforeMs)) {
            held = false;
            break;
          }
        }
        if (held) return last;
        continue;
      }
    }
    await sleep(pollMs);
  }
  return last ?? ready(dataDir);
}

/**
 * The `flair doctor` detection matrix for the ops-socket posture (flair#763,
 * Sherlock's exact six rows). Report-only — never auto-remediated (changing a
 * live socket's mode needs a restart). Pure: takes the parent-dir mode, the
 * socket mode, and whether FLAIR_SOCKET_GROUP is set (the opt-in signal).
 */
export function classifyOpsSocketPosture(
  dirMode: number,
  socketMode: number,
  groupOptIn: boolean,
): { flagged: boolean; row: string; reason: string } {
  const dm = dirMode & 0o777;
  const sm = socketMode & 0o777;
  const dirWorld = (dm & 0o007) !== 0;
  const sockWorld = (sm & 0o007) !== 0;
  const dirGroup = (dm & 0o070) !== 0;
  const sockGroup = (sm & 0o070) !== 0;

  if (groupOptIn) {
    // Deliberate multi-user posture (dir 0750 / socket 0660). Clean as long as
    // no WORLD access leaked onto either — a world bit means a regressed mode.
    if (!dirWorld && !sockWorld) {
      return {
        flagged: false,
        row: "deliberate-group-clean",
        reason: "deliberate FLAIR_SOCKET_GROUP posture (dir 0750 / socket 0660) — no world access",
      };
    }
    return {
      flagged: true,
      row: "group-opt-in-world-open",
      reason: "FLAIR_SOCKET_GROUP is set but the parent directory or socket is world-accessible",
    };
  }

  // No opt-in. World access is the worst and takes precedence.
  if (dirWorld && sockWorld) {
    return {
      flagged: true,
      row: "both-open",
      reason: "both the socket's parent directory and the socket itself are group/world-accessible",
    };
  }
  if (dirWorld) {
    return {
      flagged: true,
      row: "root-open",
      reason: "the socket's parent directory is group/world-traversable — the primary access gate is breached",
    };
  }
  if (sockWorld) {
    return {
      flagged: true,
      row: "socket-open",
      reason: "the ops socket is group/world-accessible",
    };
  }
  // No world bits, but group bits present without the opt-in.
  if (dirGroup || sockGroup) {
    return {
      flagged: true,
      row: "group-mode-without-opt-in",
      reason: "the socket carries group permissions but FLAIR_SOCKET_GROUP is not set (unintended group access)",
    };
  }
  return {
    flagged: false,
    row: "default-clean",
    reason: "owner-only posture (dir 0700 / socket 0600)",
  };
}

// ─── Target resolution (remote Flair instance) ─────────────────────────────────
// --target <url> (or FLAIR_TARGET env) points all CLI operations at a remote
// Flair instance instead of localhost. This enables bootstrapping and
// managing Fabric-deployed Flair instances.
// Resolve --target, then a positive --port on loopback, then FLAIR_TARGET.

function resolveTarget(opts: { target?: string; port?: string | number }): string | undefined {
  if (opts.target) return opts.target;
  const typed = typedPort(opts);
  if (typed !== null) return `http://127.0.0.1:${typed}`;
  return process.env.FLAIR_TARGET || undefined;
}

/** Resolve the ops API target URL from --ops-target flag or FLAIR_OPS_TARGET env.
 *  Returns undefined if neither is set (caller should fall back to derivation or localhost).
 */
function resolveOpsTarget(opts: { opsTarget?: string }): string | undefined {
  return opts.opsTarget || process.env.FLAIR_OPS_TARGET || undefined;
}

/** Check operations URL overrides first, then --target, a positive --port and FLAIR_TARGET. */
function resolveEffectiveOpsUrl(opts: { target?: string; port?: string | number; opsTarget?: string; opsPort?: string | number }): string | undefined {
  const opsTarget = resolveOpsTarget(opts);
  if (opsTarget) return opsTarget.replace(/\/$/, "");
  const typed = typedPort(opts);
  if (!opts.target && typed !== null) return `http://127.0.0.1:${credentialOpsPort(typed, { opsPort: opts.opsPort })}`;
  const target = resolveTarget(opts);
  if (target) return resolveOpsUrlFromTarget(target);
  return undefined;
}

/** The --ops-port / --ops-target a command was given (flair#3232). */
export interface OpsFlags {
  opsPort?: string | number;
  opsTarget?: string;
}

// The --ops-port and --ops-target this command was given, recorded by the
// program's preAction hook, so the ops endpoint credentialOpsUrl derives is
// the one the command resolves (flair#3232). A function that takes its own
// --ops-port / --ops-target options passes those to api() as opsFlags.
let commandOpsFlags: OpsFlags = {};

/** Test hook: forget the --ops-port / --ops-target an earlier in-process command recorded. */
export function resetCommandOpsFlags(): void {
  commandOpsFlags = {};
}

/**
 * The ops port the credential guard checks with loopback HTTP port `httpPort`
 * (flair#3232): --ops-port or FLAIR_OPS_PORT when named; else the ops port
 * recorded WITH that HTTP port (Harper's config in the default data directory,
 * then ~/.flair/config.yaml); else `httpPort - 1`. A recorded ops port is used
 * only from a record whose HTTP port is `httpPort`, so a base URL that names
 * another instance is not paired with the configured instance's ops port.
 */
function credentialOpsPort(httpPort: number, flags: OpsFlags): number {
  if (flags.opsPort !== undefined || process.env.FLAIR_OPS_PORT) {
    return resolveOpsPort({ opsPort: flags.opsPort }, httpPort);
  }
  const harper = readHarperConfig(defaultDataDir());
  const harperOps = harperPortValue(harper?.operationsApi?.network?.port);
  if (harperOps !== null && harperPortValue(harper?.http?.port) === httpPort) return harperOps;
  const config = readPortsFromConfig();
  if (config.opsPort !== null && config.port === httpPort) return config.opsPort;
  return httpPort - 1;
}

/**
 * The ops endpoint of the instance at `baseUrl`, for the credential guard
 * (flair#3232): --ops-target or FLAIR_OPS_TARGET when given; for a loopback
 * base (127.0.0.0/8, `[::1]`, `localhost`), the same host on
 * `credentialOpsPort`'s port; otherwise the derivation `--target` uses
 * (`resolveOpsUrlFromTarget`). Undefined when none can be derived, and the
 * guard then refuses a credentialed request. `flags` are the --ops-port /
 * --ops-target to use: by default the running command's.
 */
export function credentialOpsUrl(baseUrl: string, flags: OpsFlags = commandOpsFlags): string | undefined {
  const opsTarget = resolveOpsTarget(flags);
  if (opsTarget) return opsTarget.replace(/\/$/, "");
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return undefined;
  }
  if (isLoopbackHostname(url.hostname)) {
    const port = url.port !== "" ? Number(url.port) : 80;
    return `http://${url.hostname}:${credentialOpsPort(port, flags)}`;
  }
  try {
    return resolveOpsUrlFromTarget(baseUrl);
  } catch {
    return undefined;
  }
}

/**
 * Persist the instance coordinates other commands need to find and re-assert
 * this install (flair#863).
 *
 * This rewrites the file wholesale, so `opsPort`/`opsBind`/`httpBind` default to
 * whatever is already persisted rather than being dropped — otherwise an
 * unrelated caller (e.g. `flair doctor --fix` correcting a drifted HTTP port)
 * would silently erase the operator's `--ops-bind` or `--http-bind` choice and
 * the next restart would revert the bind.
 */
function writeConfig(port: number, opsPort?: number, opsBind?: string, path: string = configPath(), httpBind?: string): void {
  const resolvedOpsPort = opsPort ?? readOpsPortFromConfig(path);
  const resolvedOpsBind = opsBind ?? readOpsBindFromConfig(path);
  const resolvedHttpBind = httpBind ?? readHttpBindFromConfig(path);
  mkdirSync(dirname(path), { recursive: true });
  let body = `# Flair configuration\nport: ${port}\n`;
  if (resolvedOpsPort !== null && resolvedOpsPort !== undefined) body += `opsPort: ${resolvedOpsPort}\n`;
  if (resolvedOpsBind) body += `opsBind: ${resolvedOpsBind}\n`;
  if (resolvedHttpBind) body += `httpBind: ${resolvedHttpBind}\n`;
  writeFileSync(path, body);
}

/**
 * Persist the coordinates of the instance served from `dataDir` (flair#914).
 *
 * Harper records its OWN coordinates — `rootPath`, `http.port`,
 * `operationsApi.network.port` — into `<dataDir>/harper-config.yaml` on every
 * boot, and that is what `resolveHttpPort` reads. So there is nothing
 * instance-local for flair to write: the instance already describes itself, and
 * a second copy is a drift source, not a record (flair#937).
 *
 * What remains is the per-user file, and the GUARD on it is the whole of the
 * flair#914 fix. `init` used to write `~/.flair/config.yaml` unconditionally, so
 * `flair init --data-dir X --port P` overwrote whatever port the DEFAULT install
 * had recorded, and every later lookup answered with P. Writing it only for the
 * default install is what makes one instance's `init` unable to renumber
 * another's.
 *
 * The guard lives HERE rather than at the call sites: a caller that forgets it
 * reintroduces flair#914 silently, and there is no test that would notice at the
 * call site it was forgotten in.
 *
 * It keeps the readers that have no `--data-dir` of their own
 * (`readPortFromConfig` — `flair uninstall`, the `rem` scheduler, `api()`,
 * doctor's config line) correct for the one instance they are able to address.
 * Those read Harper's config directly when the lifecycle commands grow the flag,
 * and this file goes with them.
 */
function persistDefaultInstallCoordinates(dataDir: string, port: number, opsPort?: number, opsBind?: string, httpBind?: string): void {
  if (isDefaultDataDir(dataDir)) writeConfig(port, opsPort, opsBind, configPath(), httpBind);
}

function privKeyPath(agentId: string, keysDir: string): string {
  return agentKeyPath(keysDir, agentId);
}

function pubKeyPath(agentId: string, keysDir: string): string {
  return agentPubKeyPath(keysDir, agentId);
}


function flairPackageDir(): string {
  // dist/cli.js → package root (one level up from dist/)
  return join(import.meta.dirname ?? __dirname, "..");
}

/**
 * Harper npm package names this build knows about, newest-convention first.
 *
 * flair#870: flair depends on the BARE `harper` package name. The scoped
 * `@harperfast/harper` name is kept as a fallback so an in-place upgrade over
 * a pre-#870 install (whose node_modules still holds the scoped copy, and
 * whose Harper is the one currently serving the data dir) keeps booting until
 * the next clean install. Bare name is tried first so a tree that has BOTH
 * resolves to the one flair actually declares.
 *
 * This list is a FALLBACK, not the authority — see declaredHarperPackageNames.
 */
const KNOWN_HARPER_PACKAGE_NAMES = ["harper", "@harperfast/harper"] as const;

/**
 * The Harper package name(s) the install at `packageRoot` actually declares,
 * read fresh off disk on every call.
 *
 * flair#905: `flair upgrade` replaces this package tree while the CLI is
 * executing out of it, so anything the running code "knows" about the tree
 * describes the tree that WAS there, not the one that is. That is exactly how
 * the 0.29.0 → 0.30.0 upgrade broke: 0.30.0 renamed its Harper dependency
 * `@harperfast/harper` → `harper` (flair#870), 0.29.0's resolver only ever
 * probed the scoped name, and the post-swap tree no longer had it — so the
 * restart reported "Harper binary not found" against an install that was
 * perfectly intact. Deriving the name from the package.json sitting at
 * `packageRoot` reads the POST-swap truth instead of a compiled-in guess, so a
 * future rename cannot break the same way.
 *
 * Matches `harper` and `@scope/harper` only — never `harper-fabric-embeddings`
 * or any other `harper`-prefixed dependency.
 */
export function declaredHarperPackageNames(packageRoot: string): string[] {
  try {
    const pkg = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf-8")) as {
      dependencies?: Record<string, string>;
    };
    return Object.keys(pkg.dependencies ?? {}).filter((n) => /^(@[^/]+\/)?harper$/.test(n));
  } catch {
    return [];
  }
}

/**
 * Locate a Harper binary under `roots`, and report every path that was tried.
 *
 * The `searched` list is not decoration: "Harper binary not found" with no
 * paths is unactionable, and the message it replaced named the wrong remedy
 * (flair#905). Callers surface these paths verbatim.
 */
export function resolveHarperBin(roots: string[]): { path: string | null; searched: string[] } {
  const searched: string[] = [];
  for (const root of roots) {
    const names = [...declaredHarperPackageNames(root), ...KNOWN_HARPER_PACKAGE_NAMES];
    for (const name of names) {
      const candidate = join(root, "node_modules", ...name.split("/"), "dist", "bin", "harper.js");
      if (searched.includes(candidate)) continue;
      searched.push(candidate);
      if (existsSync(candidate)) return { path: candidate, searched };
    }
  }
  return { path: null, searched };
}

/**
 * Roots under which a Harper install is looked for: this package's own
 * directory (dist/cli.js → ../node_modules/...) then the caller's cwd.
 *
 * Recomputed per call rather than captured at module load — see
 * declaredHarperPackageNames for why anything cached across a package swap is
 * a bug waiting to happen.
 */
function harperSearchRoots(): string[] {
  return [flairPackageDir(), process.cwd()];
}

/**
 * The operator-facing message for "we looked for Harper and it isn't there".
 *
 * flair#905: the text this replaces was `Harper binary not found. Run 'flair
 * init' first.` — which is wrong twice over on an initialised instance. It
 * names no path, so there is nothing to check; and `flair init` cannot fix a
 * missing Harper (init resolves the same binary the same way) while it CAN be
 * mistaken for "re-provision my instance" by someone reading it at 3am. A
 * missing binary is an incomplete package tree, so the remedy is a reinstall.
 */
export function harperBinNotFoundMessage(searched: string[]): string {
  return [
    "Harper binary not found — this Flair package tree looks incomplete.",
    "   Searched:",
    ...searched.map((p) => `     ${p}`),
    "   Reinstall the package: npm install -g @tpsdev-ai/flair@latest",
    "   Your data in ~/.flair is untouched — `flair init` will NOT fix this (it resolves the same binary).",
  ].join("\n");
}

function harperBin(): string | null {
  return resolveHarperBin(harperSearchRoots()).path;
}

/**
 * Parse `lsof -ti` output into PIDs safe to signal as "the thing on this port".
 *
 * Two filters, both load-bearing (flair#800, extended by flair#905):
 *
 * A bare `lsof -ti :<port>` matches CLIENT sockets as well as the listening
 * server — including the calling process's OWN keep-alive connections, left by
 * anything that has spoken HTTP to that port in this run (the version-handshake
 * nudge on every command, a health probe, a caller's `fetch`). `-sTCP:LISTEN`
 * on the command narrows it to the server; this function is the second half:
 * never return our own PID, whatever lsof said. flair#800 was that exact
 * self-SIGTERM in `flair upgrade`'s stop step; the same unfiltered pattern
 * survived in `flair stop`, `flair uninstall` and `flair doctor`, where it can
 * kill the caller, kill an unrelated client, or tell an operator to `kill` the
 * PID of the shell they are typing into.
 */
export function parseListeningPids(lsofOutput: string, selfPid: number): number[] {
  return (lsofOutput ?? "")
    .trim()
    .split("\n")
    .map((s) => Number(s.trim()))
    .filter((pid) => Number.isFinite(pid) && pid > 0 && pid !== selfPid);
}

/**
 * PIDs LISTENING on `port`, never this process. Empty when nothing is there or
 * lsof is unavailable — callers treat that as "not running".
 */
function listeningPidsOnPort(port: number, exec: (cmd: string) => string): number[] {
  try {
    return parseListeningPids(exec(`lsof -ti :${port} -sTCP:LISTEN`), process.pid);
  } catch {
    return [];
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

// isLocalBase / ApiHttpError / resolveKeyPath / buildEd25519Auth / authFetch
// now live in src/lib/auth-resolve.ts (flair#747) — imported above.

/**
 * api() resolves the request's Harper HTTP/REST auth via the shared
 * `authedRequest` (src/lib/auth-resolve.ts — see that module's header for
 * the full 5-tier resolution order, including tier 5, the Ed25519 agent-key
 * FLOOR this used to lack entirely).
 *
 * SIGNING IDENTITY (flair#1183): a caller that has already resolved the signer
 * — every user-facing command does, via `resolveSigningAgentId` (flag > env >
 * config profile) — passes it as `options.agentId`, and that value is
 * AUTHORITATIVE. api() does NOT re-derive it from the environment in that case.
 * That re-derivation was the bug: api() used to compute the signer as
 * `FLAIR_AGENT_ID env > body.agentId`, so a command run with `--agent X` while
 * `FLAIR_AGENT_ID=Y` was exported signed as Y — inverting the documented
 * precedence and silently disagreeing with the record/query, which both named X.
 *
 * Only when the caller passes NO agentId (the `"agentId" in options` check
 * distinguishes an omitted key from an explicit `null`) does api() fall back to
 * the legacy request-shape extraction — FLAIR_AGENT_ID env, then an agentId
 * embedded in the body/query string. That path serves the admin/federation
 * callers that resolve no identity of their own and lean on admin-pass / the
 * floor, so their behavior is unchanged.
 *
 * This function is for the Harper HTTP/REST API.
 */
async function api(method: string, path: string, body?: any, options?: { baseUrl?: string; opsUrl?: string; opsFlags?: OpsFlags; keysDir?: string; agentId?: string | null; agentIdSource?: SigningIdentitySource; explicitAdminPass?: string; adminUser?: string; signedOnly?: boolean; refuseRedirects?: boolean; deadlineMs?: number; deadlineSource?: RequestDeadlineSource; tolerateUnparsedSuccessBody?: boolean; onSigner?: (signer: AgentSigner) => void; explicitKeyPath?: string }): Promise<any> {
  // Resolve port via the canonical path (flair#1129): options.baseUrl > FLAIR_URL > resolveHttpPort.
  // api() callers mean the default install, so resolveHttpPort({}) with no --data-dir is correct.
  const hasExplicitBase = !!(options?.baseUrl || process.env.FLAIR_URL);
  const base = options?.baseUrl ?? (process.env.FLAIR_URL || `http://127.0.0.1:${resolveHttpPort({})}`);

  let agentId: string | undefined;
  if (options && "agentId" in options) {
    // The caller resolved the signing identity (flag > env > config profile)
    // and it is AUTHORITATIVE — never override it with FLAIR_AGENT_ID here
    // (that inversion is flair#1183). An explicit null means "no identity
    // resolved"; honor it and let authedRequest fall to admin-pass / the floor.
    agentId = options.agentId ?? undefined;
  } else {
    // Legacy request-shape extraction for callers that resolve no identity of
    // their own (admin/federation ops): FLAIR_AGENT_ID env, then the body
    // (POST/PUT) / URL query params (GET).
    agentId = process.env.FLAIR_AGENT_ID || (body && typeof body === "object" ? body.agentId : undefined);
    if (!agentId && path.includes("agentId=")) {
      const match = path.match(/agentId=([^&]+)/);
      if (match) agentId = decodeURIComponent(match[1]);
    }
  }

  const requestOptions = {
    baseUrl: base,
    // flair#3232: the ops endpoint the credential guard checks with the HTTP
    // one. A caller that holds its own --ops-port / --ops-target passes them
    // in opsFlags; otherwise the running command's are used.
    opsUrl: options?.opsUrl ?? credentialOpsUrl(base, options?.opsFlags ?? commandOpsFlags),
    agentId,
    keysDir: options?.keysDir,
    explicitAdminPass: options?.explicitAdminPass,
    adminUser: options?.adminUser,
    agentIdSource: options?.agentIdSource,
    signedOnly: options?.signedOnly,
    refuseRedirects: options?.refuseRedirects,
    deadlineMs: options?.deadlineMs,
    deadlineSource: options?.deadlineSource,
    tolerateUnparsedSuccessBody: options?.tolerateUnparsedSuccessBody,
    explicitKeyPath: options?.explicitKeyPath,
    // `onSigner`: the key of a successful signed request, whether tier 5 selected it or it replaced a refused credential.
    onSignedFallback: options?.onSigner,
    onFloorSigner: options?.onSigner,
  };

  // The port the operator wrote in ~/.flair/config.yaml, when it differs from
  // the resolved one and no explicit base was given: the only port a
  // connect-phase failure may fall back to (flair#1719).
  const altPort = hasExplicitBase ? null : alternateConfiguredLocalPort({});
  const readOnly = method.toUpperCase() === "GET" || method.toUpperCase() === "HEAD";
  // Following a redirect can start another connection attempt; a connect-phase
  // failure there could cause the original write to be replayed on the alternate.
  // Refusing it (redirect: "manual") yields a named HTTP 3xx error, which is
  // never fallback-eligible because it is not a connect-phase failure.
  if (altPort !== null && !readOnly) requestOptions.refuseRedirects = true;

  try {
    return await authedRequest(method, path, body, requestOptions);
  } catch (err) {
    // A write that reached its deadline may have committed. Never replay it
    // against another port: that is a blind retry of an unknown outcome.
    // pinned by test/unit/request-deadline-2789.test.ts "a write whose deadline
    // expires exits 3 and the alternate configured port receives no request"
    if (err instanceof ApiRequestOutcomeUnknown) throw err;
    // flair#1719: the resolved port came from Harper's boot record, which can
    // be stale for the default install. Before surfacing a connect failure,
    // try the port the operator actually wrote in ~/.flair/config.yaml. Only a
    // connect-phase failure qualifies (flair#2869), or a credential-guard
    // refusal because nothing this CLI can see listens on the resolved port
    // (flair#3232: nothing was sent). The alternate port is another instance
    // endpoint, so it gets its own ops endpoint and its own guard.
    const unserved = err instanceof InstanceGuardRefusal && err.httpUnserved;
    if (altPort !== null && (isConnectPhaseFailure(err) || unserved)) {
      const altUrl = `http://127.0.0.1:${altPort}`;
      try {
        return await authedRequest(method, path, body, { ...requestOptions, baseUrl: altUrl, opsUrl: credentialOpsUrl(altUrl, options?.opsFlags ?? commandOpsFlags) });
      } catch (altErr) {
        throw describeApiConnectFailure(altErr, altUrl);
      }
    }
    throw describeApiConnectFailure(err, base);
  }
}

/**
 * Give connect-phase errors a URL and remedy; pass other errors through.
 * `flairFriendly` prints the message without a stack.
 */
function describeApiConnectFailure(err: unknown, url: string): unknown {
  if (!isConnectPhaseFailure(err)) return err;
  const friendly = new Error(
    `Cannot reach the Flair instance at ${url} — the connection failed (no HTTP response).\n`
    + `  Start it with \`flair start\`, or point this command at the right instance with `
    + `FLAIR_URL=http://127.0.0.1:<port> (or --url on commands that accept it).`,
  );
  (friendly as { flairFriendly?: boolean }).flairFriendly = true;
  (friendly as { cause?: unknown }).cause = err;
  return friendly;
}

/**
 * The authedGet `flair upgrade` verification (flair#635/#741) hands to
 * probeInstance() — now a one-line delegation to api(), since api() itself
 * carries the tier-5 agent-key floor this wrapper used to implement
 * standalone (flair#747 generalized flair#742's fix from "upgrade
 * verification only" into api()'s own resolution chain, so every api()
 * caller gets it, not just this one).
 *
 * Auth requirement of the verification target itself: /HealthDetail
 * (probeInstance's default versionPath) is NOT admin-gated — its
 * `allowRead()` is `allowVerified()` (resources/health.ts, resources/agent-
 * auth.ts), which permits ANY registered agent, not just admins. So a
 * signed request from any registered agent's key is sufficient; there's no
 * need to special-case a different, more-public endpoint.
 */
export async function verifyAuthedGet(baseUrl: string, path: string, keysDir: string): Promise<any> {
  return api("GET", path, undefined, { baseUrl, keysDir });
}

/**
 * flair#741 fix #3: does this ProbeResult's failure mean "the server
 * responded but rejected the verifier's credentials" — proof of liveness,
 * NOT a data-integrity risk — as opposed to a genuine down/unreachable/5xx
 * failure where the instance's real state can't be determined? Pure.
 *
 * This is the single predicate behind three call sites in the `upgrade`
 * command: whether the pre-upgrade credential pre-flight aborts (fix #1),
 * and whether the post-restart / post-rollback verification failure
 * messages claim "instance state UNKNOWN — do not assume data integrity"
 * (they must NOT, for this case — that's the flair#741 incident itself) or
 * explain the real, much less scary situation instead.
 */
export function isCredentialOnlyFailure(result: ProbeResult): boolean {
  return result.healthy === true && result.authFailureKind === "credentials";
}

// Readiness polling sends no credentials; the user/password parameters are unused.
export async function waitForHealth(httpPort: number, _adminUser: string, _adminPass: string, timeoutMs: number, beforeRequest?: () => Promise<void>): Promise<void> {
  const url = `http://127.0.0.1:${httpPort}/Health`;
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;
  while (Date.now() < deadline) {
    attempt++;
    if (beforeRequest) {
      const remainingBeforeHook = deadline - Date.now();
      if (remainingBeforeHook <= 0) break;
      let hookTimer: ReturnType<typeof setTimeout> | undefined;
      let hookTimedOut = false;
      try {
        const hookTimeout = new Promise<"timeout">((resolve) => {
          hookTimer = setTimeout(() => {
            hookTimedOut = true;
            resolve("timeout");
          }, remainingBeforeHook);
        });
        const outcome = await Promise.race([
          beforeRequest().then(() => "done" as const),
          hookTimeout,
        ]);
        if (outcome === "timeout" || hookTimedOut) break;
      } finally {
        if (hookTimer !== undefined) clearTimeout(hookTimer);
      }
    }
    const remainingForFetch = deadline - Date.now();
    if (remainingForFetch <= 0) break;
    try {
      const res = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(Math.min(2000, remainingForFetch)),
      });
      // 2xx and 401 show reachability; other responses keep polling.
      if (res.ok || res.status === 401) return;
    } catch { /* not ready yet */ }
    const remainingForSleep = deadline - Date.now();
    if (remainingForSleep <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(HEALTH_POLL_INTERVAL_MS, remainingForSleep)));
  }
  throw new Error(`Harper at port ${httpPort} did not respond within ${timeoutMs}ms (${attempt} attempts)`);
}

/**
 * Result of a real embed→search round-trip:
 *   - ok:       semantic recall verified (paraphrase, no keyword overlap, matched by meaning)
 *   - degraded: embeddings are NOT loaded — recall-by-meaning is dead (LOUD failure)
 *   - failed:   the instance REJECTED the probe's signature (HTTP 401/403) — a
 *               real auth defect (stale/unregistered key) or a doctor defect.
 *               flair#1501: this must be loud (✗ + remedy), never a soft
 *               "not verified".
 *   - skipped:  could not run the check (no agent / no key / write failed for unrelated reasons)
 */
export type SemanticVerifyResult =
  | { state: "ok"; score: number }
  | { state: "degraded"; detail: string }
  | { state: "failed"; detail: string }
  // flair#1023: `skipped` covers several unrelated situations, and the
  // renderer used to print ONE remedy ("pass --agent") for all of them —
  // advice that cannot fix a key that won't decode, or an HTTP 500 from the
  // probe. `reason` is what lets the caller pick a remedy that is actually
  // reachable from the failure, instead of a remedy-shaped sentence.
  | { state: "skipped"; reason: SemanticSkipReason; detail: string };

/**
 * A probe's signing identity, resolved the way a real CLI command resolves it
 * (flair#1501).
 *
 * `source` records which tier won so the probe's warning line can name it:
 *   - "flag" / "env"       — an explicit `--agent` / `FLAIR_AGENT_ID`. That
 *                            identity is used VERBATIM, registered or not: a
 *                            named identity is never silently substituted
 *                            (flair#1500), and if the server rejects it the
 *                            probe says so loudly rather than quietly trying
 *                            a different key.
 *   - "local-registered"   — nothing was named, so this is the first agent key
 *                            under `keysDir` that the instance actually
 *                            ACCEPTS (checkAgentRegistered). Before #1501 the
 *                            probe signed with whatever `.key` sorted first,
 *                            so a leftover/unregistered key turned a healthy
 *                            instance into a spurious 401 invalid_signature.
 *   - "none"               — no usable identity at all (`agentId: null`). The
 *                            caller renders this as "not verified", never as
 *                            a pass.
 */
export interface ProbeSigningIdentity {
  agentId: string | null;
  source: SigningIdentitySource | "local-registered";
  /** The key file the identity will sign with (agent identities only). */
  keyPath?: string;
  /** Human-readable reason when `agentId` is null (or the candidate list a
   *  caller wants in a warning). */
  detail?: string;
}

/** `<keysDir>/<id>.key` — the fallback key location for tests and non-standard
 *  key dirs; the standard `resolveKeyPath` lookup is always tried first. */
function fallbackKeyPath(keysDir: string, agentId: string): string | null {
  const candidate = agentKeyPath(keysDir, agentId);
  return existsSync(candidate) ? candidate : null;
}

/**
 * Resolve the identity a doctor/init probe signs with (flair#1501).
 *
 * Precedence is the SAME as every real command (`resolveSigningIdentity`:
 * `--agent` flag > `FLAIR_AGENT_ID` env) so doctor and `flair memory add`
 * cannot disagree about who is calling. The difference is what happens when
 * NOTHING is named: the old probe blindly used the first `.key` in the
 * directory — an assumption that a local key is a registered one. This instead
 * picks the first agent key the instance ACCEPTS, which is the only assumption
 * a healthy agent-keyed instance can satisfy. Node-scoped federation keys are
 * skipped (they cannot sign — flair#1193).
 *
 * Deliberately NOT falling through to an admin credential when nothing is
 * named: the embeddings/audit probes verify the agent-keyed write path, and a
 * silent admin substitution would report a healthy instance even when the
 * agent identity is broken — the exact class of false green this check exists
 * to prevent. A genuinely broken named identity still reaches the network and
 * is reported as `failed` (HTTP 401/403), not papered over.
 */
export async function resolveProbeSigningIdentity(
  baseUrl: string,
  agentIdOpt: string | undefined,
  keysDir: string,
): Promise<ProbeSigningIdentity> {
  const named = resolveSigningIdentity({ agent: agentIdOpt });
  if (named.agentId) {
    const keyPath = resolveKeyPath(named.agentId) ?? fallbackKeyPath(keysDir, named.agentId);
    return { agentId: named.agentId, source: named.source, keyPath: keyPath ?? undefined };
  }
  let keyFiles: string[] = [];
  try {
    keyFiles = readdirSync(keysDir).filter((f) => f.endsWith(".key")).sort();
  } catch { /* keysDir missing */ }
  const candidates = keyFiles
    .map((f) => f.replace(/\.key$/, ""))
    .filter((id) => isValidAgentId(id) && !isNodeKeyId(id, keysDir));
  if (candidates.length === 0) {
    return { agentId: null, source: "none", detail: "no agent id or key found" };
  }
  const rejected: string[] = [];
  for (const id of candidates) {
    const reg = await checkAgentRegistered(baseUrl, id, keysDir);
    if (reg.state === "registered") {
      const keyPath = resolveKeyPath(id) ?? fallbackKeyPath(keysDir, id);
      return { agentId: id, source: "local-registered", keyPath: keyPath ?? undefined };
    }
    rejected.push(`${id} (${reg.state}${reg.detail ? `: ${reg.detail}` : ""})`);
  }
  return {
    agentId: null,
    source: "none",
    detail: `no local agent key is registered on this instance — tried: ${rejected.join(", ")}`,
  };
}

/**
 * Verify that semantic search ACTUALLY works by storing a memory with a
 * distinctive phrase and searching for a PARAPHRASE (different words, same
 * meaning). If embeddings are loaded, the paraphrase recovers the memory by
 * meaning with a genuine semantic score. If embeddings are NOT loaded,
 * SemanticSearch falls back to keyword-only scan: the paraphrase shares no
 * keywords with the stored content, so the memory is NOT recovered (or only via
 * the `_warning` keyword-fallback marker) → "degraded".
 *
 * The probe is authenticated as a real agent (Ed25519) because SemanticSearch
 * rejects anonymous callers (401) and per-agent scoping requires it. The
 * identity is resolved the same way a real command resolves it (flair#1501):
 * `--agent` flag > `FLAIR_AGENT_ID` env, else the first local agent key the
 * instance ACCEPTS (never merely the first `.key` on disk).
 *
 * Exported so the init smoke test and unit tests can reuse the exact same gate.
 */
export async function verifySemanticSearch(
  baseUrl: string,
  agentIdOpt: string | undefined,
  keysDir: string,
): Promise<SemanticVerifyResult> {
  // Resolve an agent + key to sign with (flair#1501 — see
  // resolveProbeSigningIdentity for why the first `.key` is no longer trusted).
  const identity = await resolveProbeSigningIdentity(baseUrl, agentIdOpt, keysDir);
  const agentId = identity.agentId;
  if (!agentId) {
    return { state: "skipped", reason: "no-agent", detail: identity.detail ?? "no agent id or key found" };
  }
  const keyPath = identity.keyPath;
  if (!keyPath) {
    return { state: "skipped", reason: "no-key", detail: `no private key for agent '${agentId}'` };
  }
  // Name the signer in every failure detail (flair#1501 ask 1): an operator
  // reading `doctor`/`init` output must not have to hunt for who was signing.
  const signerLabel = `signed as '${agentId}' (${identity.source}) with key ${keyPath}`;

  // Distinctive content vs. a PARAPHRASE query with deliberately ZERO shared
  // content words. If the search recovers the memory it can ONLY be by meaning.
  //   content: "The feline predator silently stalked its unsuspecting rodent quarry at dusk."
  //   query:   "a cat hunting a mouse in the evening"
  // No word in the query appears in the content (cat≠feline, mouse≠rodent,
  // hunting≠stalked, evening≠dusk), so a keyword scan returns nothing.
  const marker = `flair-doctor-embed-check-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const id = marker;
  const content = `The feline predator silently stalked its unsuspecting rodent quarry at dusk. [${marker}]`;
  const paraphrase = "a cat hunting a mouse in the evening";

  let stored = false;
  try {
    // Write the test memory (ephemeral so it's never durable). PUT /Memory/<id>.
    const writeRes = await authFetch(baseUrl, agentId, keyPath, "PUT", `/Memory/${encodeRecordId(id)}`, {
      id, agentId, content, durability: "ephemeral", createdAt: new Date().toISOString(),
    });
    if (!writeRes.ok && writeRes.status !== 204) {
      const text = await writeRes.text().catch(() => "");
      // flair#1501: a rejected signature is either a real auth defect or a
      // doctor defect — both need a person. Never downgrade it to "skipped".
      if (writeRes.status === 401 || writeRes.status === 403) {
        return { state: "failed", detail: `probe write rejected: HTTP ${writeRes.status} ${text.slice(0, 100)} — ${signerLabel}` };
      }
      return { state: "skipped", reason: "probe-failed", detail: `could not write probe memory: HTTP ${writeRes.status} ${text.slice(0, 80)}` };
    }
    stored = true;

    // Allow the HNSW index to catch up before searching.
    await new Promise((r) => setTimeout(r, 1500));

    // Search by PARAPHRASE. scoring: "raw" so we read the unweighted semantic
    // similarity (_rawScore) directly, without recency/durability composites
    // muddying the keyword-vs-semantic distinction.
    const searchRes = await authFetch(baseUrl, agentId, keyPath, "POST", "/SemanticSearch", {
      agentId, q: paraphrase, limit: 10, scoring: "raw",
    });
    if (!searchRes.ok) {
      const text = await searchRes.text().catch(() => "");
      if (searchRes.status === 401 || searchRes.status === 403) {
        return { state: "failed", detail: `SemanticSearch rejected: HTTP ${searchRes.status} ${text.slice(0, 100)} — ${signerLabel}` };
      }
      return { state: "skipped", reason: "probe-failed", detail: `SemanticSearch failed: HTTP ${searchRes.status} ${text.slice(0, 80)}` };
    }
    const data = await searchRes.json() as { results?: any[]; _warning?: string };

    // The server sets _warning ONLY when getMode() === "none" — i.e. the
    // embedding engine failed to init and the search ran keyword-only. That is
    // the unambiguous "embeddings not loaded" signal.
    if (data._warning) {
      return { state: "degraded", detail: data._warning };
    }

    const results = data.results ?? [];
    const hit = results.find((r) => r.id === id);
    if (!hit) {
      // The paraphrase shares no keywords with the content, so a keyword-only
      // fallback can't find it. Missing the memory == recall-by-meaning is dead.
      return { state: "degraded", detail: "paraphrase did not recall the probe memory (keyword-only fallback active)" };
    }

    // A genuine semantic hit has a positive similarity score. The keyword bonus
    // is +0.05; since there is no keyword overlap here, any score above that
    // floor can only come from vector similarity. Require a real semantic score.
    const score = typeof hit._rawScore === "number" ? hit._rawScore : (hit._score ?? 0);
    if (score <= 0.05) {
      return { state: "degraded", detail: `probe recalled with non-semantic score ${score} (keyword/zero)` };
    }
    return { state: "ok", score };
  } catch (err: unknown) {
    // flair#1023: distinguish "your key will not load" from "the probe
    // request failed". The former is raised before any request leaves the
    // process, so it is never evidence about the instance — and "pass
    // --agent" cannot fix it.
    if (err instanceof KeyLoadError) {
      return { state: "skipped", reason: "key-load", detail: err.message };
    }
    const message = err instanceof Error ? err.message : String(err);
    return { state: "skipped", reason: "probe-failed", detail: `probe error: ${message.slice(0, 100)}` };
  } finally {
    // Best-effort cleanup of the ephemeral probe memory.
    if (stored) {
      try {
        await authFetch(baseUrl, agentId, keyPath, "DELETE", `/Memory/${encodeRecordId(id)}`);
      } catch { /* leave the ephemeral row; it'll age out */ }
    }
  }
}

/**
 * Result of a real write→read_audit_log round-trip (flair#970):
 *   - ok:       the probe's writes came back as audit entries — the audit log
 *               is RECORDING NOW. Deliberately not carrying any stronger
 *               claim: this proves current recording, never historical
 *               completeness (a node that joined or resynced via base copy has
 *               a hard start boundary at copy time — harper#2212 — so "ok"
 *               must never be rendered as "history complete/healthy").
 *   - degraded: cause "not-recording" — read_audit_log answered cleanly but
 *               the probe's writes are missing (audit enabled, pipeline not
 *               recording: the exact silent state flair#970 observed);
 *               cause "disabled" — read_audit_log 400s because
 *               `logging.auditLog` is off in the ROOT harperdb-config.yaml.
 *   - failed:   the instance REJECTED the probe's signature (HTTP 401/403 on a
 *               write) — a real auth defect (stale/unregistered key) or a
 *               doctor defect. flair#1501: loud (✗ + remedy), never a soft
 *               "UNVERIFIED".
 *   - skipped:  could not run the check (no agent/key, no admin credentials
 *               for the ops API, ops API unreachable, probe write failed for
 *               an unrelated reason). Callers MUST render this as UNVERIFIED —
 *               an unrun check must not look like a pass.
 */
export type AuditVerifyResult =
  | { state: "ok" }
  | { state: "degraded"; cause: "not-recording" | "disabled"; detail: string }
  | { state: "failed"; detail: string }
  | { state: "skipped"; reason: AuditSkipReason; detail: string };

export type AuditSkipReason =
  | "no-agent"
  | "no-key"
  | "key-load"
  | "no-admin-credentials"
  | "probe-failed";

/**
 * Positive control for the Harper audit log (flair#970): verify that audit
 * ACTUALLY records by writing and then reading the audit trail back — never by
 * trusting the `audit: true` flag `describe_table` reports.
 *
 * Why a positive control: records applied via cluster base-copy/resync are
 * committed with audit explicitly disabled (harper Table.ts isCopyApply, filed
 * upstream as harper#2212), so a node can report audit enabled, answer
 * read_audit_log with HTTP 200, and still hold zero entries. Before this
 * check, nothing in flair declared, read, or verified audit — the canonical
 * check that cannot fire.
 *
 * Probe (modeled on verifySemanticSearch above, same skipped/degraded/ok
 * discipline):
 *   1. PUT an ephemeral probe row (id `flair-doctor-audit-probe-<uuid>`,
 *      short inert marker content — ephemeral durability so a failed cleanup
 *      self-prunes; the DELETE in `finally` is best-effort).
 *   2. PATCH it — verified live on harper@5.2.0: PATCH /Memory/<id> returns
 *      204 and generates an audit entry with operation "patch" (PUT generates
 *      "upsert", DELETE "delete").
 *   3. `read_audit_log` (search_type hash_value, the probe id) over the ops
 *      API with Basic admin auth — the operations API only exists on its own
 *      port/socket, so the agent's Ed25519 header cannot authenticate it.
 *   4. Assert BOTH write entries are present. The probe's own DELETE lands
 *      AFTER the read, so it is never required (audit is append-only; the
 *      probe's entries persisting after the row is gone is by design).
 *
 * All assertions are BOOLEAN (entry counts only). Audit entries carry full
 * record images (`records: [value]`), so no entry content is ever copied into
 * a result detail — the detail strings are fixed text plus counts/statuses.
 */
export async function verifyAuditLog(
  baseUrl: string,
  agentIdOpt: string | undefined,
  keysDir: string,
  opsUrl: string,
  adminUser: string | undefined,
  adminPass: string | undefined,
  readFetch?: typeof fetch,
): Promise<AuditVerifyResult> {
  // Resolve an agent + key to sign the probe writes with — identical
  // resolution to verifySemanticSearch (flair#1501) so the two probes agree on
  // identity, and neither signs with a stale first-`.key`-on-disk.
  const identity = await resolveProbeSigningIdentity(baseUrl, agentIdOpt, keysDir);
  const agentId = identity.agentId;
  if (!agentId) {
    return { state: "skipped", reason: "no-agent", detail: identity.detail ?? "no agent id or key found" };
  }
  const keyPath = identity.keyPath;
  if (!keyPath) {
    return { state: "skipped", reason: "no-key", detail: `no private key for agent '${agentId}'` };
  }
  const signerLabel = `signed as '${agentId}' (${identity.source}) with key ${keyPath}`;
  if (!adminUser || !adminPass) {
    return {
      state: "skipped",
      reason: "no-admin-credentials",
      detail: "no admin credentials for the ops API (read_audit_log requires them)",
    };
  }

  const id = `flair-doctor-audit-probe-${randomUUID()}`;
  const path = `/Memory/${encodeRecordId(id)}`;
  let stored = false;
  try {
    // Write 1: PUT the probe row. Ephemeral durability — TTL is the cleanup
    // backstop if the finally-DELETE fails.
    const putRes = await authFetch(baseUrl, agentId, keyPath, "PUT", path, {
      id,
      agentId,
      content: `flair doctor audit probe (inert marker, safe to ignore) [${id}]`,
      durability: "ephemeral",
      createdAt: new Date().toISOString(),
    });
    if (!putRes.ok && putRes.status !== 204) {
      const text = await putRes.text().catch(() => "");
      if (putRes.status === 401 || putRes.status === 403) {
        return { state: "failed", detail: `probe write rejected: HTTP ${putRes.status} ${text.slice(0, 100)} — ${signerLabel}` };
      }
      return { state: "skipped", reason: "probe-failed", detail: `could not write probe row: HTTP ${putRes.status}` };
    }
    stored = true;

    // Write 2: PATCH — a second, distinct audit-visible write (live-verified
    // to produce its own entry on harper@5.2.0; see doc comment).
    const patchRes = await authFetch(baseUrl, agentId, keyPath, "PATCH", path, {
      content: `flair doctor audit probe (inert marker, second write) [${id}]`,
    });
    if (!patchRes.ok && patchRes.status !== 204) {
      const text = await patchRes.text().catch(() => "");
      if (patchRes.status === 401 || patchRes.status === 403) {
        return { state: "failed", detail: `probe write rejected: HTTP ${patchRes.status} ${text.slice(0, 100)} — ${signerLabel}` };
      }
      return { state: "skipped", reason: "probe-failed", detail: `could not apply second probe write: HTTP ${patchRes.status}` };
    }

    // Read the audit trail back over the ops API.
    let auditRes: Response;
    try {
      auditRes = await (readFetch ?? fetch)(`${opsUrl.replace(/\/+$/, "")}/`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Basic ${Buffer.from(`${adminUser}:${adminPass}`).toString("base64")}`,
        },
        body: JSON.stringify({
          operation: "read_audit_log",
          database: "flair",
          table: "Memory",
          search_type: "hash_value",
          search_values: [id],
        }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err: unknown) {
      if (err instanceof InstanceGuardRefusal) throw err;
      const message = err instanceof Error ? err.message : String(err);
      return { state: "skipped", reason: "probe-failed", detail: `ops API unreachable at ${opsUrl} (${message.slice(0, 80)})` };
    }
    if (auditRes.status === 400) {
      // harper rejects read_audit_log with HTTP 400 ("To use this operation
      // audit log must be enabled in harperdb-config.yaml") when
      // logging.auditLog is off — live-verified on harper@5.2.0.
      return { state: "degraded", cause: "disabled", detail: "read_audit_log rejected the probe: audit logging is not enabled on this instance" };
    }
    if (!auditRes.ok) {
      // 401/403/404/5xx tell us nothing about whether audit records — that is
      // "could not verify", never "verified" and never "broken".
      return { state: "skipped", reason: "probe-failed", detail: `read_audit_log failed: HTTP ${auditRes.status}` };
    }
    const body = (await auditRes.json().catch(() => null)) as
      | Record<string, Array<{ operation?: string }>>
      | null;
    // BOOLEAN classification only: count the probe's write entries. Audit
    // entries carry full record images — none of that content may reach the
    // result (and via it, doctor/init output).
    const entries = body && Array.isArray(body[id]) ? body[id] : [];
    const writeEntries = entries.filter((e) => e && typeof e === "object" && e.operation !== "delete");
    if (writeEntries.length >= 2) {
      return { state: "ok" };
    }
    // Enabled-but-empty (or partial) is the critical row: we put data in and
    // could not see it come back — the pipeline is broken, not "empty". The
    // pre-fix world silently passed this as ok.
    return {
      state: "degraded",
      cause: "not-recording",
      detail: `probe made 2 writes; read_audit_log returned ${writeEntries.length} write ${writeEntries.length === 1 ? "entry" : "entries"}`,
    };
  } catch (err: unknown) {
    if (err instanceof InstanceGuardRefusal) throw err;
    if (err instanceof KeyLoadError) {
      return { state: "skipped", reason: "key-load", detail: err.message };
    }
    const message = err instanceof Error ? err.message : String(err);
    return { state: "skipped", reason: "probe-failed", detail: `probe error: ${message.slice(0, 100)}` };
  } finally {
    // Best-effort cleanup — ephemeral TTL is the backstop if this fails. The
    // DELETE itself appends one more audit entry AFTER the read, by design.
    if (stored) {
      try {
        await authFetch(baseUrl, agentId, keyPath, "DELETE", path);
      } catch { /* leave the ephemeral row; it'll age out */ }
    }
  }
}

// ─── Doctor: client-integration network checks (flair#588) ────────────────────
//
// The pure filesystem checks (MCP block parsing, CLAUDE.md, SessionStart hook)
// live in src/doctor-client.ts. These two are network-dependent and live here
// because they reuse authFetch/resolveKeyPath, which are private to this file.

/**
 * Quick, offline-tolerant reachability probe for a Flair instance's HTTP
 * endpoint — GETs /Health with a short timeout. Never hangs, never throws:
 * any failure (timeout, DNS, connection refused, bad URL) is "unreachable".
 * Mirrors the doctor action's own probePort helper (3000ms AbortSignal.timeout
 * style), but takes a full URL since client configs point at arbitrary hosts.
 */
export async function probeFlairReachable(url: string, timeoutMs = 2000): Promise<boolean> {
  try {
    const res = await fetch(`${url.replace(/\/+$/, "")}/Health`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.status > 0;
  } catch {
    return false;
  }
}

/**
 * Is `agentId` actually registered on the Flair instance at `baseUrl`? Signs
 * GET /Agent/:id with the agent's own key (same pattern as the `flair init`
 * verification at line ~2043 and `flair agent rotate` at line ~2596) —
 * reuses authFetch/resolveKeyPath rather than duplicating the signing logic.
 *
 *   200            -> "registered"
 *   401/403 carrying the server's "unknown_agent" signal -> "not-registered"
 *     (see below — this is the actual live behavior for a missing agent, NOT
 *     404)
 *   any other status, or a network error/timeout -> "unreachable" (could not
 *     verify one way or the other — e.g. a bare 401/403/500 doesn't tell us
 *     whether the agent exists, so we don't claim NOT registered on those)
 *   the key file exists but will not load -> "key-unreadable" (flair#1023 —
 *     signing happens strictly before the request, so authFetch can only
 *     raise KeyLoadError while the instance is still untouched. This USED to
 *     land in the catch below and be reported as "instance unreachable",
 *     which doctor printed directly beneath its own "Harper responding" tick)
 *   no local key found for agentId (checked resolveKeyPath, then keysDir) -> "no-key"
 *     (can't sign the request at all — distinct from "unreachable" so the
 *     caller can print an accurate reason)
 *
 * Why not 404: an unregistered agent never actually reaches the /Agent/:id
 * resource handler (which is where a 404 would come from) — Flair's own
 * signed-auth middleware (resources/auth-middleware.ts) rejects the request
 * first, once it can't find an Agent record matching the signing identity.
 * On current main that's an explicit `401 {"error":"unknown_agent"}` — Live-
 * verified 2026-07-07 against a local Flair instance with a resolvable-but-
 * unregistered signing key: `401 Unauthorized`, body `{"error":"unknown_agent"}`.
 * Some server versions/paths may instead surface Harper's native
 * AccessViolation as a 403 for the same condition, so both codes are checked
 * — but ONLY when the response also carries the unknown-agent marker; a bare
 * 401/403 without it (e.g. a real AccessViolation for an agent that exists
 * but fails a resource-level authorization check) stays "unreachable", since
 * the server can't always distinguish "agent doesn't exist" from "signing key
 * doesn't match a known agent" and we don't want to falsely claim
 * not-registered on that ambiguity. We only make the not-registered call
 * because we ALREADY have a local signing key that resolved for this
 * agentId (checked above) — so this isn't a client-side key problem, and the
 * server naming the agent unknown is a reliable, actionable signal.
 */
export async function checkAgentRegistered(
  baseUrl: string,
  agentId: string,
  keysDir: string,
): Promise<{ state: AgentGateState; detail?: string }> {
  let keyPath: string | null;
  try {
    keyPath = resolveKeyPath(agentId);
    if (!keyPath) {
      const candidate = agentKeyPath(keysDir, agentId);
      if (existsSync(candidate)) keyPath = candidate;
    }
  } catch (err) {
    if (err instanceof AgentKeyPathRefusal) return { state: "no-key", detail: err.message };
    throw err;
  }
  if (!keyPath) {
    return { state: "no-key", detail: `no local key for agent '${agentId}' to sign the check` };
  }
  try {
    const res = await authFetch(baseUrl, agentId, keyPath, "GET", `/Agent/${encodeRecordId(agentId)}`);
    if (res.ok) return { state: "registered" };
    if (res.status === 404) return { state: "not-registered" };
    const text = await res.text().catch(() => "");
    if ((res.status === 401 || res.status === 403) && /unknown_agent/i.test(text)) {
      return { state: "not-registered", detail: `HTTP ${res.status} ${text.slice(0, 80)}` };
    }
    return { state: "unreachable", detail: `HTTP ${res.status} ${text.slice(0, 80)}` };
  } catch (err: unknown) {
    // flair#1023: a key that will not load is NOT a reachability fact. It is
    // raised before the request is sent, so reporting it as "unreachable"
    // sends the operator to firewalls and ports for a problem that is on
    // their own disk.
    if (err instanceof KeyLoadError) {
      return { state: "key-unreadable", detail: err.message };
    }
    const message = err instanceof Error ? err.message : String(err);
    return { state: "unreachable", detail: `instance unreachable: ${message.slice(0, 100)}` };
  }
}

/**
 * Is `pid` a process that exists right now? Signal 0 performs the permission
 * and existence checks without delivering anything (flair#1022) — a `hdb.pid`
 * left behind by a process that is gone is not evidence about a running
 * instance, and treating it as such produces confident wrong answers.
 */
function isProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// Used during restart to confirm the old Harper process actually exited before
// we start polling /Health — otherwise the still-shutting-down old process can
// answer and we'd declare restart success while a gap is still ahead.
// Cap sleeps at the remaining time; probe once after the last wake, then stop (flair#2357).
export async function waitForProcessExit(
  pid: number,
  timeoutMs: number,
  probe: (pid: number) => PidLiveness = probePidLiveness,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (probe(pid).kind === "gone") return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(HEALTH_POLL_INTERVAL_MS, remaining)));
  }
  throw new Error(`Process ${pid} did not exit within ${timeoutMs}ms`);
}

function readHarperPid(dataDir: string): number | null {
  const pidFile = join(dataDir, "hdb.pid");
  if (!existsSync(pidFile)) return null;
  try {
    const n = Number(readFileSync(pidFile, "utf-8").trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/**
 * flair#1345 — Harper returns the SAME 401 `{"error":"Login failed"}` for a
 * wrong password and for a nonexistent username, and the CLI's errors used
 * to hint only at the password. On an instance whose superuser is not named
 * `admin` (now reachable in practice: the #604/#610 `authorizeLocal: false`
 * hardening removed the credential-less loopback path, so these calls MUST
 * send real Basic auth) that sent operators down the wrong trail entirely.
 * Name both causes, each with the knob that fixes it.
 */
function opsAuth401Hint(adminUser: string | undefined): string {
  if (adminUser === undefined) {
    // No credentials were sent at all (local caller riding authorizeLocal) —
    // "wrong password or username" would be asserting a cause that isn't
    // established. The remedy is to send credentials.
    return (
      "\n  No admin credentials were sent and the instance rejected the request." +
      "\n  Pass --admin-pass <pass> or --admin-pass-file <path> (and --admin-user <name> if the superuser is not 'admin')."
    );
  }
  return (
    `\n  The operations API rejected the admin credentials (tried username '${adminUser}'). Two possible causes:` +
    "\n  - wrong password — check --admin-pass / --admin-pass-file / FLAIR_ADMIN_PASS" +
    `\n  - wrong username — this instance's superuser may not be '${adminUser}'; pass --admin-user <name> or set FLAIR_ADMIN_USER`
  );
}

/**
 * Seed an agent record via the Harper operations API.
 * Accepts either a port number (localhost) or a full URL string (--target).
 *
 * Fabric provisioning supplies the selected administrator for this insert.
 */
// ─── flair#1790: the ops-API seed names its failure and retries once ──────────
//
// Both seed helpers below insert through the operations API with a single bare
// `fetch` under a 10 s client timeout. On a timeout that surfaced ONLY as an
// undici `DOMException [TimeoutError]` stack — no operation, no target, no
// timeout value — so a post-restart `flair init` that timed out produced an
// unactionable failure and no daemon evidence.
//
// The wrap here names the failure and retries the insert ONCE, on the CLIENT
// timeout only. The retry is safe because the insert is idempotent: a duplicate
// answers 409 (or a "duplicate"/"already exists" body) and is treated as
// success below, so a retried insert cannot double-apply. What is NOT retried:
// an auth failure (401 keeps its existing hint) or any other HTTP or network
// error — those are answers, not stalls.
//
// This is diagnosis + ergonomics, NOT a claim about WHY a seed timed out; the
// mechanism is unknown (flair#1790).
const OPS_AGENT_SEED_TIMEOUT_MS = 10_000;
const OPS_AGENT_SEED_ATTEMPTS = 2;

/**
 * A target URL safe to print: userinfo and query/fragment stripped. The seed
 * target is operator-supplied (`--target` / `--ops-target`), so it may carry
 * credentials or query values that must never reach init output or a log line.
 */
function sanitizeOpsTargetUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return raw.replace(/\/\/[^/@]*@/, "//").split(/[?#]/)[0];
  }
}

/**
 * True only for the abort our OWN AbortSignal.timeout raises (never a server
 * answer, never a foreign abort). Checked by name AND by the attempt's own
 * signal being aborted (flair#1790 review S1), so a stray TimeoutError from some
 * other AbortSignal is not retried as if it were ours.
 */
function isOwnedSeedTimeout(err: unknown, signal?: AbortSignal): boolean {
  const name = (err as { name?: unknown } | null | undefined)?.name;
  if (name !== "TimeoutError" && name !== "AbortError") return false;
  return signal ? signal.aborted : true;
}

interface OpsSeedRequest {
  /** Raw target URL (sanitised before it reaches any message). */
  url: string;
  auth?: string;
  /**
   * The fetch to send with: a credential helper's (src/lib/instance-credential-send.ts),
   * which sets the Authorization header itself, so `auth` is then unset. Default: the global fetch.
   */
  fetchImpl?: (input: string, init: RequestInit) => Promise<Response>;
  body: unknown;
  /** Message label, e.g. "Agent" / "Federation Instance". */
  kind: string;
  /** Lowercase noun, e.g. "agent" / "federation instance". */
  noun: string;
  /** Fully-qualified table, e.g. "flair.Agent" / "flair.Instance". */
  tableName: string;
  /** The record id being seeded. */
  id: string;
  /** Kind-specific 401 message (the existing hint text is preserved). */
  auth401Message: (text: string) => string;
  /**
   * When set, the 401 is an operator sentence (flair#1749: the port was
   * already held by a Harper this init did not start). Print it without a
   * stack. Unset keeps today's thrown Error.
   */
  auth401Friendly?: boolean;
  /** Kind-specific generic non-ok message (the existing text is preserved). */
  httpErrorMessage: (status: number, text: string) => string;
  /**
   * flair#2084 — set by the Agent seed, which decides on the stored row. The
   * last attempt's successful answer whose body read times out returns as
   * unreadable (empty text) instead of throwing. An insert whose outcome is
   * unknown is thrown marked `insertOutcomeUnknown`, with `insertAttempts`:
   * one whose attempts got no answer (each timed out before a response, or a
   * request failed before one), or any failure after a retried attempt that
   * may have landed: one that timed out before a response, or a successful
   * response, whose headers arrived, with a body that did not arrive in time.
   */
  storedRowDecides?: boolean;
}

/** What one Agent insert attempt got: `answered` when a response arrived. */
export interface AgentInsertAttempt {
  answered: boolean;
  outcome: string;
}

/**
 * flair#2084 — mark an Agent insert whose outcome is unknown: it may have
 * landed. `attempts` says what each attempt got, in order.
 */
function insertOutcomeUnknown(err: unknown, attempts: AgentInsertAttempt[]): Error {
  const marked = err instanceof Error ? err : new Error(String(err), { cause: err });
  Object.assign(marked, { insertOutcomeUnknown: true, insertAttempts: attempts });
  return marked;
}

/**
 * The concise both-attempts-timed-out CLI error. `flairFriendly` makes runCli
 * print just this sentence (no undici/Node stack); the cause stays attached for
 * `--verbose`/diagnostics and is never printed by the default handler.
 */
function opsSeedBothAttemptsTimedOut(
  req: Pick<OpsSeedRequest, "noun" | "tableName" | "id">,
  sanitizedUrl: string,
  cause: unknown,
): Error {
  const message =
    `Flair could not seed ${req.noun} '${req.id}': Operations API insert into ${req.tableName} at ` +
    `${sanitizedUrl} timed out on both attempts (${OPS_AGENT_SEED_TIMEOUT_MS} ms per attempt). ` +
    `Inspect the target daemon's logs, then rerun the same init command.\n` +
    `A timed-out insert may still complete; retrying the same ${req.noun} ID is supported.`;
  const err = new Error(message, { cause });
  (err as { flairFriendly?: boolean }).flairFriendly = true;
  return err;
}

/**
 * POST one ops-API insert, retrying once on the client timeout. The response
 * body is read under the SAME attempt's signal, so each attempt's fresh
 * deadline covers the body read too. Returns normally on success or on the
 * idempotent duplicate path; throws a named error otherwise.
 */
async function opsSeedInsertWithRetry(req: OpsSeedRequest): Promise<{ outcome: "inserted" | "already exists"; text: string }> {
  const sanitizedUrl = sanitizeOpsTargetUrl(req.url);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(req.auth ? { Authorization: `Basic ${req.auth}` } : {}),
  };
  const overallStart = Date.now();
  // flair#2084 — each retried attempt, which may have landed. A later
  // failure does not settle it: the Agent seed then throws that failure marked
  // unknown. A later confirmation or duplicate is handled as usual.
  const retried: AgentInsertAttempt[] = [];
  const earlierNote = () =>
    `\nAn earlier attempt ${retried.map((a) => a.outcome).join("; ")}, so that insert may have landed.`;
  for (let attempt = 1; attempt <= OPS_AGENT_SEED_ATTEMPTS; attempt++) {
    const attemptStart = Date.now();
    // A FRESH deadline per attempt; the response-body read runs under the SAME
    // signal, so it too is bounded by this attempt's timeout.
    const signal = AbortSignal.timeout(OPS_AGENT_SEED_TIMEOUT_MS);
    const fetchFn = req.fetchImpl ?? fetch;
    let status: number | undefined;
    try {
      let res: Response;
      try {
        res = await fetchFn(req.url, {
          method: "POST",
          headers,
          body: JSON.stringify(req.body),
          signal,
        });
      } catch (e: unknown) {
        // flair#2084 — a request that failed before any response (not our
        // timeout, not a guard refusal, which sends nothing) got no answer.
        if (req.storedRowDecides && !isOwnedSeedTimeout(e, signal) && !(e instanceof InstanceGuardRefusal)) {
          const marked = insertOutcomeUnknown(e, [...retried, { answered: false, outcome: "failed before an answer" }]);
          if (retried.length > 0) marked.message += earlierNote();
          throw marked;
        }
        throw e;
      }
      status = res.status;
      let text: string;
      try {
        text = await res.text();
      } catch (e: unknown) {
        // flair#1790 follow-up (A): an owned BODY-READ timeout is retryable ONLY
        // for an OK response — a 2xx whose body stalled is OUR stall, so retry
        // it. For a NON-OK response the STATUS is the answer: use empty text and
        // fall through to the status handling (401 → auth error first, then
        // 409/marker → duplicate) instead of retrying away the real error. A 401
        // whose body read stalls must stay the auth error, not become a
        // bogus "timed out on both attempts".
        // flair#2084: the Agent seed's LAST attempt keeps the unreadable 2xx
        // instead, and the caller decides on the stored row.
        const lastAgentAttempt = req.storedRowDecides === true && attempt === OPS_AGENT_SEED_ATTEMPTS;
        if (res.ok && isOwnedSeedTimeout(e, signal) && !lastAgentAttempt) throw e;
        text = "";
      }
      // flair#1790 review C2: 401 FIRST. An auth failure must never be masked by
      // a body that happens to carry a "duplicate"/"already exists" marker.
      if (res.status === 401) {
        const err = new Error(req.auth401Message(text));
        if (req.auth401Friendly) (err as { flairFriendly?: boolean }).flairFriendly = true;
        throw err;
      }
      // THEN the idempotent duplicate path: an unconditional 409, then the
      // marker match for the remaining non-OK shapes.
      const duplicate = res.status === 409 || text.includes("duplicate") || text.includes("already exists");
      if (!res.ok && !duplicate) throw new Error(req.httpErrorMessage(res.status, text));
      // Success, or the idempotent duplicate path.
      const outcome = res.ok ? "inserted" : "already exists";
      if (attempt > 1) {
        console.log(
          `${req.kind} seed attempt ${attempt} completed in ${Date.now() - attemptStart} ms (${outcome}); ` +
            `total ${Date.now() - overallStart} ms.`,
        );
      }
      return { outcome, text };
    } catch (err) {
      // Auth / HTTP / other network errors are answers, not stalls: never retried.
      if (!isOwnedSeedTimeout(err, signal)) {
        // flair#2084 — after a retried attempt this failure stays terminal
        // and keeps its status and message, with the earlier attempt noted, but
        // leaves the registration unknown.
        if (req.storedRowDecides && retried.length > 0 && (err as { insertOutcomeUnknown?: unknown }).insertOutcomeUnknown !== true) {
          const marked = insertOutcomeUnknown(err, [...retried, status === undefined
            ? { answered: false, outcome: "was refused before it was sent" }
            : { answered: true, outcome: `was refused with HTTP ${status}` }]);
          marked.message += earlierNote();
          throw marked;
        }
        throw err;
      }
      const timedOut: AgentInsertAttempt = status === undefined
        ? { answered: false, outcome: "timed out before an answer" }
        : { answered: true, outcome: `returned HTTP ${status}, whose body did not arrive in time` };
      if (attempt < OPS_AGENT_SEED_ATTEMPTS) {
        console.warn(
          `${req.kind} seed attempt ${attempt} timed out after ${OPS_AGENT_SEED_TIMEOUT_MS} ms; retrying once. ` +
            `Target: ${sanitizedUrl} (${req.noun} '${req.id}').`,
        );
        retried.push(timedOut);
        continue;
      }
      const exhausted = opsSeedBothAttemptsTimedOut(req, sanitizedUrl, err);
      throw req.storedRowDecides ? insertOutcomeUnknown(exhausted, [...retried, timedOut]) : exhausted;
    }
  }
  // Not reached: the last attempt returns or throws.
  throw new Error(`${req.kind} seed made no attempt`);
}

export async function seedAgentViaOpsApi(
  opsPortOrUrl: number | string,
  agentId: string,
  pubKeyB64url: string,
  adminUser: string,
  adminPass?: string,
  /**
   * Attribute an operations 401 only to the same sole PID before and
   * after the insert. An HTTP listener cannot identify the operations holder.
   */
  occupiedListener?: OperationsPortAttribution,
  /**
   * The target instance's own federation id, resolved by the caller through
   * the rule in src/lib/agent-home.ts. When supplied (including an explicit
   * null), the new Agent row carries it as its home (`originatorInstanceId`),
   * and the create ignores any other source. When omitted, the field is left
   * off the row.
   */
  homeInstanceId?: string | null,
  /** A credential helper's fetch, which carries the admin credential itself; `adminPass` is then omitted. */
  fetchImpl?: (input: string, init: RequestInit) => Promise<Response>,
  /**
   * The instance's HTTP endpoint, as the caller resolved it (flair#2084).
   * With `adminPass` and no `fetchImpl`, a stored-row read after an insert
   * that was not confirmed goes through this command's instance guard for
   * this endpoint and the ops endpoint; without it that read is refused.
   */
  httpUrl?: string,
): Promise<void> {
  // Validate the Fabric seed id before the insert.
  if (!isValidAgentId(agentId)) {
    throw new Error(invalidAgentIdMessage(agentId));
  }
  const url = typeof opsPortOrUrl === "number"
    ? `http://127.0.0.1:${opsPortOrUrl}/`
    : `${opsPortOrUrl.replace(/\/$/, "")}/`;
  // Send Basic auth whenever the caller passed an adminPass. The caller decides
  // when to omit it (e.g., local target with authorizeLocal=true).
  const auth = adminPass !== undefined ? Buffer.from(`${adminUser}:${adminPass}`).toString("base64") : undefined;
  // The ops-API insert bypasses the Agent resource layer, so Agent.post()'s
  // 1.0 Principal defaults (kind/status/displayName/admin/defaultTrustTier/type)
  // never run. Without them a remote-seeded agent lands kind=null, status=null
  // and is invisible to roster/presence/Office-Space queries that filter on
  // status='active' or kind='agent' (#521). Mirror Agent.post() exactly here.
  const now = new Date().toISOString();
  const record: Record<string, unknown> = {
    id: agentId,
    name: agentId,
    type: "agent",
    kind: "agent",
    status: "active",
    displayName: agentId,
    admin: false,
    defaultTrustTier: "unverified",
    publicKey: pubKeyB64url,
    createdAt: now,
    updatedAt: now,
  };
  // flair#2433 — the new row's home is the creating instance's id. A create
  // stamps it and ignores anything else; the caller passes the id it resolved
  // through the one shared rule (src/lib/agent-home.ts). An omitted id leaves the
  // field off (the pre-fix shape, for callers that do not stamp).
  if (homeInstanceId !== undefined) stampAgentHome(record, homeInstanceId);
  const body = {
    operation: "insert",
    database: "flair",
    table: "Agent",
    records: [record],
  };
  const answer = await opsSeedInsertWithRetry({
    url,
    auth,
    ...(fetchImpl ? { fetchImpl } : {}),
    body,
    kind: "Agent",
    noun: "agent",
    tableName: "flair.Agent",
    id: agentId,
    auth401Message: (text) => {
      if (!occupiedListener) {
        return `Operations API insert failed (401): ${text}${opsAuth401Hint(auth === undefined && fetchImpl === undefined ? undefined : adminUser)}`;
      }
      let after: OccupiedHarperListener;
      try {
        after = occupiedListener.reread();
      } catch {
        after = { port: occupiedListener.before.port, pids: [], dataDirs: [], pidsKnown: false };
      }
      return occupiedListenerAuthFailure({
        lead: "Operations API insert failed (401): ",
        bodyText: text,
        listener: stableAnsweredHolder(occupiedListener.before, after),
      });
    },
    auth401Friendly: occupiedListener !== undefined,
    httpErrorMessage: (status, text) => `Operations API insert failed (${status}): ${text}`,
    storedRowDecides: true,
  });
  // flair#2084 — only an insert Harper CONFIRMS wrote this row: its
  // inserted_hashes is exactly this one id, its skipped_hashes is absent or
  // empty, and it carries no error (agentInsertConfirmed). A duplicate, or a
  // success that is not that confirmation (a skip, or a body that is
  // unreadable or malformed), requires the stored-row read. The seed is
  // refused unless that read answers exactly one row with this id whose kind
  // may act; a guard can refuse the read before it is sent, which refuses the
  // seed too. A non-duplicate HTTP failure (and any 401, even with a duplicate
  // marker) was already thrown above, with no read; another non-OK response
  // with HTTP 409 or a recognized duplicate marker is treated as a duplicate,
  // which requires the read.
  if (answer.outcome === "inserted" && agentInsertConfirmed(answer.text, agentId)) return;
  await requireActingStoredAgent({ url, httpUrl, adminUser, adminPass, fetchImpl }, agentId);
}

/**
 * Whether the Agent insert's answer CONFIRMS this id. The seed submits one
 * record, so a confirmation is an object whose inserted_hashes is exactly
 * `[agentId]` and whose skipped_hashes is absent or an empty array, and which
 * also passes writeConfirmed's shared rule (no error). Any other id list or
 * skip list is not a confirmation.
 */
function agentInsertConfirmed(text: string, agentId: string): boolean {
  const result = parsedJsonOrNull(text);
  if (result === null || typeof result !== "object" || Array.isArray(result)) return false;
  const { inserted_hashes: inserted, skipped_hashes: skipped } = result as Record<string, unknown>;
  if (!Array.isArray(inserted) || inserted.length !== 1 || inserted[0] !== agentId) return false;
  if (skipped !== undefined && !(Array.isArray(skipped) && skipped.length === 0)) return false;
  return writeConfirmed(result, "inserted_hashes", agentId);
}

function parsedJsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Read the stored Agent row after an insert that was not confirmed, and throw
 * unless the read answers exactly one row with this id whose kind may act.
 * With `adminPass` and no caller fetch, this read's credential goes only
 * through this command's instance guard for the instance's HTTP and ops
 * endpoints (instanceOpsFetcher, src/lib/instance-credential-send.ts), which
 * sets the Authorization header; when the guard refuses, or there is no HTTP
 * endpoint to give it, the read is refused before anything is sent. (The
 * insert before it sent Basic credentials directly.) A caller's fetch, which
 * carries its own credential, or a credential-free local call sends it
 * directly.
 */
async function requireActingStoredAgent(
  target: {
    url: string;
    httpUrl: string | undefined;
    adminUser: string;
    adminPass: string | undefined;
    fetchImpl: ((input: string, init: RequestInit) => Promise<Response>) | undefined;
  },
  agentId: string,
): Promise<void> {
  const { url, httpUrl, adminUser, adminPass, fetchImpl } = target;
  // `seedUnverified`: the registration was neither confirmed nor read back,
  // so it may or may not have landed (on flair init's provisioning leg,
  // finishRemoteInit names the recovery).
  const fail = (message: string, seedUnverified = true) => Object.assign(new Error(message), { flairFriendly: true, seedUnverified });
  const unconfirmed = `agent '${agentId}' was not confirmed as inserted`;
  let send: (input: string, init: RequestInit) => Promise<Response>;
  if (fetchImpl !== undefined) send = fetchImpl;
  else if (adminPass === undefined) send = fetch;
  else if (httpUrl === undefined) {
    throw fail(`${unconfirmed}, so its stored row must be read, and that read was refused before it was sent: this command sends the admin credential for it only through the instance guard, which needs the instance's HTTP endpoint, and this command did not resolve one. Re-run with --target <the instance's URL>. The seed was refused. The insert may already have landed, so the re-run can find agent '${agentId}' already present.`);
  } else {
    send = instanceOpsFetcher(
      { httpUrl, opsUrl: url },
      { scheme: "basic", user: adminUser, secret: adminPass, source: adminPassSource(adminPass) },
    );
  }
  let res: Response;
  let text: string;
  try {
    res = await send(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ operation: "search_by_id", database: "flair", table: "Agent", ids: [agentId], get_attributes: ["*"] }),
      signal: AbortSignal.timeout(OPS_AGENT_SEED_TIMEOUT_MS),
    });
    text = await res.text();
  } catch (err) {
    const failure = fail(`${unconfirmed}, and its stored row could not be read (${err instanceof Error ? err.message : String(err)}); the seed was refused.`);
    // A guard refusal, which sent nothing, stays whole for a caller that words
    // its own recovery (flair init's provisioning leg).
    if (err instanceof InstanceGuardRefusal) Object.assign(failure, { guardRefusal: err });
    throw failure;
  }
  if (!res.ok) throw fail(`${unconfirmed}, and reading its stored row failed (${res.status}); the seed was refused.`);
  const rows = parsedJsonOrNull(text);
  const row = Array.isArray(rows) && rows.length === 1 ? rows[0] : undefined;
  if (row === null || typeof row !== "object" || Array.isArray(row) || (row as { id?: unknown }).id !== agentId) {
    throw fail(`${unconfirmed}, and the stored-row read did not answer exactly one row for it; the seed was refused.`);
  }
  const refusal = storedAgentKindRefusal((row as { kind?: unknown }).kind);
  if (refusal) {
    throw fail(`agent '${agentId}' already exists with a stored kind that may not act (${refusal}), so the seed was refused.`, false);
  }
}

// Fabric provisioning sends the operations insert to the ops endpoint, not /Agent (#499).
/**
 * Seed an agent through the ops API, stamping the TARGET instance's own
 * federation id as the new row's home (flair#2433). The id is resolved through
 * the one shared rule (src/lib/agent-home.ts, over the same
 * src/lib/instance-identity-row.ts decision the server uses), so this path
 * cannot disagree with the Agent resource's own stamp. A null id (no single
 * Instance row) writes an explicit null — the defined local-origin state.
 */
export async function seedAgentWithLocalHome(
  opsPortOrUrl: number | string,
  agentId: string,
  pubKeyB64url: string,
  adminUser: string,
  adminPass?: string,
  occupiedListener?: OperationsPortAttribution,
  /** A credential helper's fetch for both requests, which carries the admin credential itself; `adminPass` is then omitted. */
  fetchImpl?: (input: string, init: RequestInit) => Promise<Response>,
  /** The instance's HTTP endpoint, as the caller resolved it; see seedAgentViaOpsApi. */
  httpUrl?: string,
): Promise<void> {
  const home = await resolveTargetInstanceId(agentHomeEndpoint(opsPortOrUrl, adminUser, adminPass, fetchImpl as typeof fetch | undefined));
  await seedAgentViaOpsApi(opsPortOrUrl, agentId, pubKeyB64url, adminUser, adminPass, occupiedListener, home, fetchImpl, httpUrl);
}

// ─── FederationInstance seed via ops API ──────────────────────────────────────
//
// Remote init writes FederationInstance through the ops API (Basic auth with
// admin:admin-pass), not the REST API (which needs server-side HDB_ADMIN_PASSWORD
// — unavailable on Fabric).  Same pattern as seedAgentViaOpsApi above.
//
// `adminPass` is optional (symmetry with seedAgentViaOpsApi): a local caller may
// omit it and ride authorizeLocal, which the Harper ops API honors today — a
// header-less loopback request is auto-authorized as super_user (flair#610).
// When passed, the helper sends Basic admin auth so it never depends on that
// ambient elevation and behaves identically against a remote or hardened
// instance. Hardening that posture is tracked in flair#654.

export async function seedFederationInstanceViaOpsApi(
  opsPortOrUrl: number | string,
  instanceId: string,
  publicKey: string,
  role: string,
  adminUser: string,
  adminPass?: string,
  fetchImpl?: typeof fetch,
): Promise<void> {
  const url = typeof opsPortOrUrl === "number"
    ? `http://127.0.0.1:${opsPortOrUrl}/`
    : `${opsPortOrUrl.replace(/\/$/, "")}/`;
  // Send Basic auth whenever the caller passed an adminPass. The caller decides
  // when to omit it (e.g., local target with authorizeLocal=true).
  const auth = adminPass !== undefined ? Buffer.from(`${adminUser}:${adminPass}`).toString("base64") : undefined;
  const now = new Date().toISOString();
  const body = {
    operation: "insert",
    database: "flair",
    table: "Instance",
    records: [{
      id: instanceId,
      publicKey,
      role,
      status: "active",
      createdAt: now,
      updatedAt: now,
    }],
  };
  await opsSeedInsertWithRetry({
    url,
    auth,
    body,
    fetchImpl,
    kind: "Federation Instance",
    noun: "federation instance",
    tableName: "flair.Instance",
    id: instanceId,
    auth401Message: (text) =>
      `Federation Instance insert via ops API failed (401): ${text}${opsAuth401Hint(auth === undefined ? undefined : adminUser)}`,
    httpErrorMessage: (status, text) => `Federation Instance insert via ops API failed (${status}): ${text}`,
  });
}

// ─── Federation instance identity (flair#1883) ───────────────────────────────
//
// A hub's identity is ONE `flair.Instance` row. `GET /FederationInstance`
// find-or-creates it (`role: "spoke"`); `flair init --remote` used to INSERT a
// second row under a fresh id, so a hub could hold a spoke row and a hub row and
// every reader that took "the first row" answered from whichever the table
// yielded first. `reconcileFederationInstanceViaOpsApi` is init's writer: it
// reads the rows and decides (create / set the ONE row's role to hub / no-op /
// refuse), never inserting over an existing identity. The decisions themselves
// live in src/lib/instance-identity-row.ts, shared with the cleanup sweep and
// doctor. After it writes, it RE-READS: a row that appeared in its read-then-
// insert window (a concurrent `GET /FederationInstance` find-or-creates one) is
// reported with the prune remedy rather than counted as a successful init. The
// re-read must also hold the row it just WROTE (flair#1883 round 6): an empty
// table or one different row is refused, naming what was found, because an
// absent or wrong hub identity is not a completed init.

/** The ops endpoint trio (URL, user, optional pass) as the identity helpers want it. */
function federationInstanceEndpoint(
  opsPortOrUrl: number | string,
  adminUser: string,
  adminPass?: string,
  fetchImpl?: typeof fetch,
): OpsEndpoint {
  const opsUrl = typeof opsPortOrUrl === "number" ? `http://127.0.0.1:${opsPortOrUrl}` : opsPortOrUrl;
  return {
    opsUrl,
    // A caller without a pass sends no Authorization header — same posture as
    // seedFederationInstanceViaOpsApi (loopback authorizeLocal).
    ...(adminPass !== undefined ? { credentials: { user: adminUser, pass: adminPass } } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
  };
}

/**
 * Reconcile the hub identity row for `flair init --remote` and, as `command`, `flair federation token`.
 *
 * Returns what actually happened so the caller's log line can name it: an
 * `already-hub` re-run must not claim it wrote anything.
 *
 * The write is verified by re-reading, not assumed (flair#1883 round 2): the
 * read-then-write window is real, and a `GET /FederationInstance` landing in it
 * leaves two rows. Reporting that as `created` would claim an identity this
 * instance does not have.
 *
 * The re-read must hold the row it just wrote (flair#1883 round 6): an empty
 * table (the insert never landed) or one different row (the update went
 * elsewhere) used to verify as success, and the caller adopted the id anyway.
 */
export async function reconcileFederationInstanceViaOpsApi(
  opsPortOrUrl: number | string,
  create: { instanceId: string; publicKey: string },
  adminUser: string,
  adminPass?: string,
  opts?: { fetchImpl?: typeof fetch; command?: string },
): Promise<{ action: "created" | "updated" | "already-hub"; id: string }> {
  const endpoint = federationInstanceEndpoint(opsPortOrUrl, adminUser, adminPass, opts?.fetchImpl);
  const rows = await readInstanceRows(endpoint);
  const decision = decideHubReconcile(rows);
  switch (decision.kind) {
    case "refuse-multiple":
      throw new Error(multipleInstanceRowsMessage(decision.rows, opts?.command));
    case "already-hub":
      return { action: "already-hub", id: decision.id };
    case "update-role":
      await updateInstanceRole(endpoint, decision.id, "hub");
      await assertSingleInstanceRowAfterWrite(endpoint, decision.id, opts?.command);
      return { action: "updated", id: decision.id };
    default:
      // The create path keeps the insert (and its retry/401 guidance) unchanged.
      await seedFederationInstanceViaOpsApi(opsPortOrUrl, create.instanceId, create.publicKey, "hub", adminUser, adminPass, opts?.fetchImpl);
      await assertSingleInstanceRowAfterWrite(endpoint, create.instanceId, opts?.command);
      return { action: "created", id: create.instanceId };
  }
}

/**
 * Re-read after a write: it must hold exactly the ONE hub row that was written.
 *
 * More than one row now means the write raced another writer (a `GET
 * /FederationInstance` creates one), and the caller must hear the refusal — with
 * the prune remedy — instead of a success line. An EMPTY table, one OTHER row,
 * or the expected id with a non-hub role is a failure too (flair#1883 round 6):
 * each names what the re-read found, because "the write did not land" and "the
 * write landed elsewhere" are different operator problems.
 */
async function assertSingleInstanceRowAfterWrite(endpoint: OpsEndpoint, expectedId: string, command?: string): Promise<void> {
  const verification = verifyInstanceWrite(await readInstanceRows(endpoint), expectedId);
  if (verification.kind === "refuse-multiple") throw new Error(multipleInstanceRowsMessage(verification.rows, command));
  if (verification.kind === "not-verified") throw new Error(instanceWriteNotVerifiedMessage(expectedId, verification.found, command));
}

// ─── Provision Flair on Harper Fabric ──────────────────────────────────────
//
// Atomic provisioning for a fresh Harper Fabric cluster: builds a deploy
// tarball with .env baked in, deploys via ops API, waits for restart, and
// creates the super_user admin account.

/**
 * Categories of ops API refusal that select fixed descriptions. `callOpsApi` reads the
 * parsed body's `error` string, or `message` only when the body has no `error`
 * key at all, classifies it only when the response's status (and, for
 * already-exists, operation) is the one that category describes, and throws a
 * fixed, code-defined description; the body itself never reaches the message, in
 * any encoding (issue #3144). already-exists requires the captured name to equal
 * the username this request submitted.
 */
export type OpsApiErrorCategory = "already-exists" | "not-permitted" | "authentication-failed";

const OPS_API_ERROR_DESCRIPTIONS: Record<OpsApiErrorCategory, string> = {
  "already-exists": "the user already exists",
  "not-permitted": "the operation is not permitted for this role",
  "authentication-failed": "authentication failed",
};

const OPS_API_REFUSAL_DESCRIPTION = "the ops API refused the request (details withheld)";

/**
 * Harper's exact wording for each category, anchored to the whole field value.
 * These strings are read here, for classification only, and are never copied
 * into a message.
 */
const OPS_API_ERROR_PATTERNS: ReadonlyArray<readonly [OpsApiErrorCategory, RegExp]> = [
  ["already-exists", /^User (.+) already exists$/],
  ["not-permitted", /^This operation is not authorized due to role restrictions and\/or invalid database items$/],
  ["authentication-failed", /^Login failed$/],
];

/** The status (and, for already-exists, operation) each category is defined by. */
function categoryMatches(category: OpsApiErrorCategory, status: number, operation: string): boolean {
  switch (category) {
    case "already-exists":
      return status === 409 && operation === "add_user";
    case "not-permitted":
      return status === 403;
    case "authentication-failed":
      return status === 401;
  }
}

/** A non-2xx ops API response, reduced to a category and a fixed description. */
export class OpsApiError extends Error {
  readonly status: number;
  readonly operation: string;
  readonly category: OpsApiErrorCategory | null;

  constructor(status: number, operation: string, category: OpsApiErrorCategory | null) {
    super(
      `Ops API call failed (${status}) for '${operation}': ` +
        (category === null ? OPS_API_REFUSAL_DESCRIPTION : OPS_API_ERROR_DESCRIPTIONS[category]),
    );
    this.name = "OpsApiError";
    this.status = status;
    this.operation = operation;
    this.category = category;
  }
}

function classifyOpsApiError(
  status: number,
  operation: string,
  body: Record<string, unknown>,
  text: string,
): OpsApiErrorCategory | null {
  // Classify the parsed body's `error` string, or `message` only when the body
  // has no `error` key at all, and only when the status (and, for already-exists,
  // operation) is the category's own. Anything else — a non-JSON body, a value
  // that is not a string, another field, another status, or another operation for
  // already-exists — is unclassified. The value is never returned or printed.
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const value = "error" in record ? record.error : record.message;
  if (typeof value !== "string") return null;
  for (const [category, pattern] of OPS_API_ERROR_PATTERNS) {
    if (!categoryMatches(category, status, operation)) continue;
    const match = pattern.exec(value);
    if (match === null) continue;
    if (category === "already-exists") {
      // Match the submitted username, not another user named by the response.
      if (typeof body.username !== "string" || match[1] !== body.username) return null;
    }
    return category;
  }
  return null;
}

export async function callOpsApi(
  opsUrl: string,
  body: Record<string, unknown>,
  user: string,
  pass: string,
): Promise<any> {
  const url = `${opsUrl.replace(/\/$/, "")}/`;
  const auth = Buffer.from(`${user}:${pass}`).toString("base64");
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(auth ? { Authorization: `Basic ${auth}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err: unknown) {
    let target = "the configured ops target";
    try {
      const parsed = new URL(opsUrl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") target = parsed.origin;
    } catch {}
    let category = "no response";
    const seen = new Set<unknown>();
    for (let current = err; current && typeof current === "object" && !seen.has(current);) {
      seen.add(current);
      const failure = current as { code?: unknown; name?: unknown; cause?: unknown };
      if (failure.code === "ECONNREFUSED" || failure.code === "ConnectionRefused") {
        category = "connection refused";
        break;
      }
      if (failure.name === "TimeoutError" || failure.code === "ETIMEDOUT" || failure.code === "UND_ERR_CONNECT_TIMEOUT") {
        category = "timed out";
        break;
      }
      current = failure.cause;
    }
    throw new Error(
      `ops API request got no response from ${target} (${category}). ` +
      `Set --ops-target or FLAIR_OPS_TARGET to override.`,
    );
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const operation = typeof body.operation === "string" ? body.operation : "unknown";
    throw new OpsApiError(res.status, operation, classifyOpsApiError(res.status, operation, body, text));
  }
  return res.json();
}

/**
 * Build the component tarball `flair init --remote` uploads via the ops API.
 *
 * ── What was wrong here (flair#1005 item 2) ─────────────────────────────────
 * This function wrote a `.env` into its temp directory and then packed an
 * EXPLICIT entries list that did not contain it, so the file was discarded with
 * the temp directory on every call. It had been that way since the writer landed:
 * a writer whose output nothing consumed. `.env` is now in the list, which is the
 * whole of the fix — and `init-remote-ops.test.ts` asserts the entry is present
 * in a real tarball, because "the file was written" was never evidence of
 * anything.
 *
 * ── Why `publicUrl` replaced the password parameter (flair#1011) ────────────
 * The discarded file assigned `HDB_ADMIN_PASSWORD` and `FLAIR_ADMIN_PASSWORD`.
 * Shipping it as-is would have made a latent hazard live, for two independent
 * reasons: Harper composes its own configuration before a component's `.env`
 * loads, so `HDB_ADMIN_PASSWORD` set this way is a credential Harper is
 * structurally unable to honour while flair reads it — two sources, one name,
 * nothing comparing them; and the payload is ingested into Harper's
 * `hdb_deployment` record, which is replicated to every node and retained for
 * rollback, so anything in it is persisted cluster-wide.
 *
 * The parameter is REMOVED rather than validated. A caller cannot pass a password
 * to a function that has nowhere to put one, and no future edit can reintroduce
 * one without also reintroducing the parameter. The admin credential still
 * reaches the instance the way it always actually did — `add_user`/`alter_user`
 * over the ops API in `provisionFabric`.
 */
export async function buildDeployTarball(
  projectRoot: string,
  publicUrl: string | null,
): Promise<{ tarballB64: string }> {
  const tmpDir = mkdtempSync(join(tmpdir(), "flair-deploy-"));
  try {
    // Copy deployment files into temp directory
    const entries = ["dist", "schemas", "config.yaml", "package.json", "LICENSE", "README.md", "SECURITY.md"];
    if (existsSync(join(projectRoot, "ui"))) entries.push("ui");

    for (const entry of entries) {
      const src = join(projectRoot, entry);
      const dst = join(tmpDir, entry);
      if (existsSync(src)) {
        cpSync(src, dst, { recursive: true });
      }
    }

    // The component's environment. Harper reads this file only because
    // config.yaml declares its `loadEnv` plugin (flair#1010) — without that
    // declaration the file is present and inert, which is what made flair#1000
    // hard to see. An existing `.env` in the project root is merged, never
    // replaced; planComponentEnv keeps an operator's own value for the key.
    const existingEnvPath = join(projectRoot, COMPONENT_ENV_FILENAME);
    const existingEnv = existsSync(existingEnvPath) ? readFileSync(existingEnvPath, "utf8") : null;
    const plan = planComponentEnv(existingEnv, publicUrl);
    for (const notice of plan.notices) console.warn(`⚠ flair init --remote: ${notice}`);
    const envText = plan.text ?? existingEnv;
    if (envText !== null) {
      assertNoSecretKeysAdded(existingEnv, envText);
      writeFileSync(join(tmpDir, COMPONENT_ENV_FILENAME), envText, { mode: 0o600 });
      entries.push(COMPONENT_ENV_FILENAME);
    }

    // Build compressed tarball
    const tarballPath = join(tmpDir, "deploy.tar.gz");
    await createTar(
      { gzip: true, cwd: tmpDir, file: tarballPath, portable: true },
      entries,
    );

    const buf = readFileSync(tarballPath);
    return { tarballB64: buf.toString("base64") };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function waitForFlairRestart(
  targetUrl: string,
  maxWaitMs: number = 30_000,
): Promise<void> {
  const url = `${targetUrl.replace(/\/$/, "")}/FederationPair`;
  const intervalMs = 1_000;
  const deadline = Date.now() + maxWaitMs;

  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(5_000),
      });
      const text = await res.text().catch(() => "");
      // The resource handler responds with "instanceId and publicKey required"
      // when the deployment is live and Flair is serving requests.
      if (text.includes("instanceId and publicKey required")) return;
    } catch {
      // Not ready yet — keep polling
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Flair did not respond within ${maxWaitMs / 1000}s`);
}

/**
 * The Harper user provisioning selected for the rest of a remote `flair init`
 * run, and the password that user has.
 *
 * `created` is true when provisioning set this user's password to the chosen
 * Flair admin password (which init writes to the admin-pass file):
 * `add_user` created `admin`, or `alter_user` reset an `admin` that already
 * existed. It is false when the run reused an existing super_user cluster
 * administrator, in which case `password` is the cluster administrator's own
 * password that the operator supplied.
 */
export interface ProvisionedFabricPrincipal {
  username: string;
  password: string;
  created: boolean;
}

/**
 * Callbacks a caller (remote `flair init`) uses to persist the Flair
 * administrator password around the cluster change (flair#3130).
 */
export interface FabricProvisionHooks {
  /**
   * Runs after the existing-user read decides this run will attempt to set `admin`'s
   * password, and BEFORE the first cluster write. A throw aborts with nothing
   * changed on the cluster.
   */
  beforeAdminPasswordApplied?: () => void;
  /**
   * Runs before attempting the add_user or alter_user request that sets
   * `admin`'s password. A failure after this point may have reached the cluster
   * even when this function throws.
   */
  adminPasswordRequestSent?: () => void;
  /** Runs after add_user/alter_user for `admin` succeeded. */
  afterAdminPasswordApplied?: () => void;
}

export async function provisionFabric(
  target: string,
  opsTarget: string,
  clusterAdminUser: string,
  clusterAdminPass: string,
  flairAdminPass: string,
  hooks: FabricProvisionHooks = {},
): Promise<ProvisionedFabricPrincipal> {
  const projectRoot = process.cwd();

  // 1. Read the cluster's existing users BEFORE any cluster write. The answer
  // decides whether this run attempts to set `admin`'s password, and a read that fails
  // must refuse: treating an unknown as "not a super_user" would go on to
  // change a cluster we could not read.
  console.log("Checking existing cluster users via ops API...");
  let userInfo: any;
  try {
    userInfo = await callOpsApi(opsTarget, {
      operation: "list_users",
    }, clusterAdminUser, clusterAdminPass);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Could not read the cluster's existing users, so provisioning refused to change anything: ${message}`,
    );
  }
  // list_users returns an array of user objects with role/permission info.
  // A success response of any other shape is unknown, and an unknown is never
  // "no super_user": refuse before the password is saved or anything is written.
  if (!Array.isArray(userInfo)) {
    throw new Error(
      "The cluster's list_users response was not an array, so provisioning refused to change anything",
    );
  }
  const users = userInfo;
  const usernames: string[] = [];
  const superUsers: (boolean | undefined)[] = [];
  for (const record of users) {
    const username =
      record !== null && typeof record === "object" && !Array.isArray(record)
        ? typeof record.username === "string"
          ? record.username
          : typeof record.user?.username === "string"
            ? record.user.username
            : undefined
        : undefined;
    // A record with no readable username could be the cluster administrator,
    // so it still refuses before anything is staged or written.
    if (username === undefined || username === "") {
      throw new Error(
        "The cluster's list_users response contained a record with no readable username, so provisioning refused to change anything",
      );
    }
    usernames.push(username);
    // Only the authenticated cluster administrator and `admin` decide
    // provisioning, so only their records need a boolean super_user. Harper
    // accepts a role that holds database grants and no super_user flag, and
    // such an unrelated user must not make remote init refuse.
    if (username === clusterAdminUser || username === DEFAULT_ADMIN_USER) {
      const permission = record?.role?.permission ?? record?.permission;
      const superUser = permission?.super_user;
      if (typeof superUser !== "boolean") {
        throw new Error(
          "The cluster's list_users response contained a malformed record for a user that decides provisioning, so provisioning refused to change anything",
        );
      }
      superUsers.push(superUser);
    } else {
      superUsers.push(undefined);
    }
  }
  const clusterAdminRecords = usernames.filter((name) => name === clusterAdminUser).length;
  if (clusterAdminRecords !== 1) {
    throw new Error(
      `The cluster's list_users response does not confirm the cluster administrator '${clusterAdminUser}' exactly once, so provisioning refused to change anything`,
    );
  }
  const adminRecords = usernames.filter((name) => name === DEFAULT_ADMIN_USER).length;
  if (adminRecords > 1) {
    throw new Error(
      `The cluster's list_users response lists more than one Flair administrator '${DEFAULT_ADMIN_USER}' record, so provisioning refused to change anything`,
    );
  }
  const clusterAdminIndex = usernames.indexOf(clusterAdminUser);
  const clusterAdminIsSuperUser = superUsers[clusterAdminIndex] === true;
  const adminExists = adminRecords === 1;

  if (!clusterAdminIsSuperUser) {
    // Save the password before anything on the cluster changes.
    hooks.beforeAdminPasswordApplied?.();
  }

  // 2. Build and deploy component tarball. `target` is the served URL this
  // function verifies against in step 3 — the same value the component must
  // advertise in OAuth/A2A discovery, so it is what FLAIR_PUBLIC_URL is set from
  // (flair#1005). A loopback target supplies nothing: see resolveDeployPublicUrl.
  console.log("Building deploy tarball...");
  const { tarballB64 } = await buildDeployTarball(projectRoot, resolveDeployPublicUrl(target));

  console.log("Deploying via ops API...");
  await callOpsApi(opsTarget, {
    operation: "deploy_component",
    project: "flair",
    payload: tarballB64,
    restart: "rolling",
  }, clusterAdminUser, clusterAdminPass);

  // 3. Wait for restart
  console.log("Waiting for Flair to restart...");
  await waitForFlairRestart(target);
  console.log("Flair is running ✓");

  // 4. Provision Harper super_user
  // Since custom-admin-username support is merged, the username doesn't have to be "admin".
  // We can use the cluster-admin user directly if it's already a super_user.
  if (clusterAdminIsSuperUser) {
    // Reuse branch: the cluster administrator is already a super_user, so the
    // later calls authenticate as that administrator with the password the
    // operator supplied; this run did not create `admin`.
    console.log(`Cluster admin '${clusterAdminUser}' is already a super_user — reusing it as the init principal`);
    return { username: clusterAdminUser, password: clusterAdminPass, created: false };
  } else {
    console.log(`Provisioning Harper user 'admin' as super_user...`);
    hooks.adminPasswordRequestSent?.();
    await callOpsApi(opsTarget, {
      operation: adminExists ? "alter_user" : "add_user",
      username: "admin",
      password: flairAdminPass,
      role: "super_user",
      active: true,
    }, clusterAdminUser, clusterAdminPass);
    console.log(adminExists ? "User 'admin' updated ✓" : "User 'admin' created ✓");
    hooks.afterAdminPasswordApplied?.();
    return { username: "admin", password: flairAdminPass, created: true };
  }
}

// ─── flair_pair_initiator role ──────────────────────────────────────────────
//
// Hub instances need a `flair_pair_initiator` role so that bootstrap credentials
// (created in PR-2) can pass platform auth on Harper Fabric before reaching the
// FederationPair resource handler.  The role carries no table permissions itself
// — the resource's own allowCreate bypass handles route-level access once the
// request gets through the auth gate.

/**
 * Canonical permission spec for flair_pair_initiator.
 *
 * The role intentionally carries NO table permissions — its only job is to exist
 * so bootstrap credentials can pass Harper platform auth before reaching the
 * FederationPair resource handler (the resource's own allowCreate bypass handles
 * route-level access). A bare role with both flags false is valid, grants nothing,
 * and is exactly that intent.
 *
 * This previously carried an all-false `flair.tables` block, but Harper's add_role
 * REJECTED the whole spec with a 400 (verified live against a spawned Harper):
 *   - `cluster_user` is not a recognized top-level key — Harper reads unknown keys
 *     as database names ("database 'cluster_user' does not exist");
 *   - the table names were the logical shorthand, not the real @table names
 *     ("Table 'flair.Workspace' does not exist" — it's WorkspaceState; "Event" is
 *     OrgEvent; "OAuth" is OAuthClient);
 *   - each grant omitted the required `attribute_permissions` array.
 * The all-false block granted nothing anyway, so dropping it loses no capability
 * and unbreaks fresh hub provisioning (where add_role runs and the 400 aborted
 * `flair init --remote`). Only top-level booleans Harper recognizes remain.
 */
const PAIR_INITIATOR_PERMISSION = {
  super_user: false,
  structure_user: false,
} as const;

/**
 * The `id` that `alter_role` addresses a role by. `list_roles` answers with each
 * role's `id`, and Harper 5.2.8 rejects an `alter_role` that omits it ("Id can't
 * be blank").
 */
function alterRoleId(roleName: string, existing: any): string {
  const id = existing?.id;
  if (typeof id !== "string" || id.length === 0) {
    throw new Error(`alter_role for '${roleName}': list_roles returned no id for the role`);
  }
  return id;
}

/**
 * Idempotently ensures the `flair_pair_initiator` role exists on the Harper
 * instance at `opsUrl` with the canonical permission spec.
 *
 * - If the role is absent → `add_role`
 * - If it exists with different permissions → `alter_role` to bring it into spec
 * - If it already matches → no-op
 */
export async function ensureFlairPairInitiatorRole(
  opsUrl: string,
  adminUser: string,
  adminPass: string,
): Promise<void> {
  const ROLE_NAME = "flair_pair_initiator";

  // 1. Check for existing role
  let roles: any[] = [];
  try {
    const result = await callOpsApi(opsUrl, { operation: "list_roles" }, adminUser, adminPass);
    roles = Array.isArray(result) ? result : [];
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`ensureFlairPairInitiatorRole: list_roles failed: ${msg}`);
  }

  const existing = roles.find(
    (r: any) => r.role === ROLE_NAME || r.name === ROLE_NAME,
  );

  if (!existing) {
    // 2a. Role absent → create it
    console.log(`Creating role '${ROLE_NAME}'...`);
    await callOpsApi(opsUrl, {
      operation: "add_role",
      role: ROLE_NAME,
      permission: PAIR_INITIATOR_PERMISSION,
    }, adminUser, adminPass);
    console.log(`Role '${ROLE_NAME}' created ✓`);
    return;
  }

  // 2b. Role exists — check if permissions match the canonical spec
  const existingPerm = existing.permission ?? existing.role?.permission;
  const canonicalStr = JSON.stringify(PAIR_INITIATOR_PERMISSION);
  const existingStr  = JSON.stringify(existingPerm);

  if (existingStr === canonicalStr) {
    console.log(`Role '${ROLE_NAME}' already exists with correct permissions — skipping`);
    return;
  }

  // 2c. Permissions differ → bring into spec via alter_role
  console.log(`Role '${ROLE_NAME}' exists but permissions differ — updating...`);
  await callOpsApi(opsUrl, {
    operation: "alter_role",
    id: alterRoleId(ROLE_NAME, existing),
    role: ROLE_NAME,
    permission: PAIR_INITIATOR_PERMISSION,
  }, adminUser, adminPass);
  console.log(`Role '${ROLE_NAME}' updated ✓`);
}

/** A permission's grants as text, keys sorted. `false`, null and empty entries grant nothing and are left out. */
function grantsText(permission: unknown): string {
  const grants = (value: any): unknown => {
    if (value === null || typeof value !== "object") return value || undefined;
    const kept = Object.keys(value).sort().map((key) => [key, grants(value[key])]).filter(([, v]) => v !== undefined);
    return kept.length > 0 ? kept : undefined;
  };
  return JSON.stringify(grants(permission)) ?? "";
}

/**
 * The same role for `flair federation token`: added with the same permission when
 * it is absent. A role of that name with other grants throws, and so do several
 * roles of that name (Harper's add_user refuses them too); none is altered, and
 * nothing is printed. `send` makes one operations-API request, throwing on failure.
 */
async function requireFlairPairInitiatorRole(send: (body: Record<string, unknown>) => Promise<any>): Promise<void> {
  const read = async (): Promise<any[]> => {
    const roles = await send({ operation: "list_roles" });
    if (!Array.isArray(roles)) throw new Error("list_roles did not return a list of roles");
    return roles.filter((r: any) => r?.role === PAIR_INITIATOR_ROLE || r?.name === PAIR_INITIATOR_ROLE);
  };
  let found = await read();
  if (found.length === 0) {
    try {
      await send({ operation: "add_role", role: PAIR_INITIATOR_ROLE, permission: PAIR_INITIATOR_PERMISSION });
      return;
    } catch (err) {
      // Another command may have added it since the read; only a role that is there now counts.
      found = await read();
      if (found.length === 0) throw err;
    }
  }
  const several = found.length > 1;
  const permission = found[0].permission;
  if (!several && permission && grantsText(permission) === grantsText(PAIR_INITIATOR_PERMISSION)) return;
  const [it, role] = several ? ["them", "roles"] : ["it", "role"];
  const ids = found.map((r) => (r.id ? `id ${JSON.stringify(r.id)}` : "id not in the answer")).join(", ");
  throw new Error((several ? `${found.length} roles of that name exist, and none was changed. `
    : "a role of that name exists with other rights than pairing gives it, and it was not changed. ") +
    `If nothing else uses ${it}, drop the users that hold ${it}, unused pairing users (pair-bootstrap-...) included, ` +
    `with the operations API's drop_user, then the ${role} with drop_role (${ids}). Harper keeps a role that has active users`);
}

// ─── flair_agent role ────────────────────────────────────────────────────────
//
// The grant spec (FLAIR_AGENT_PERMISSION) lives in src/lib/flair-agent-role.ts,
// shared with the server's startup check (resources/flair-agent-role-boot.ts).

/**
 * Idempotently ensures the `flair_agent` role exists on the Harper instance at
 * `opsUrl` with the canonical least-privilege spec (ensureFlairAgentRoleWith,
 * shared with the server's start).
 *
 * - absent → `add_role`
 * - exists with different permissions → `alter_role`
 * - already matches → no-op
 */
export async function ensureFlairAgentRole(
  opsUrl: string,
  adminUser: string,
  adminPass: string,
): Promise<void> {
  const outcome = await ensureFlairAgentRoleWith((body) => callOpsApi(opsUrl, body, adminUser, adminPass));
  if (outcome === "created") console.log(`Role '${FLAIR_AGENT_ROLE_NAME}' created ✓`);
  else if (outcome === "updated") console.log(`Role '${FLAIR_AGENT_ROLE_NAME}' updated ✓`);
  else console.log(`Role '${FLAIR_AGENT_ROLE_NAME}' already exists with correct permissions — skipping`);
}

/**
 * Shared Harper user that verified Ed25519 agents are resolved to.
 * The gate side (resources/agent-auth.ts) defines the same name.
 */
export { FLAIR_AGENT_USERNAME };

/**
 * Idempotently ensures the shared `flair-agent` Harper user exists with the
 * `flair_agent` role (ensureFlairAgentUserWith, shared with the server's start).
 * After successful provisioning, verified non-admin agents resolve to this user
 * (`getUser("flair-agent", null)` — no password check, identity already proven
 * cryptographically), replacing the old `getUser("admin")` super_user elevation.
 *
 * The password is random and never used for authentication: the agent path
 * resolves the user without it, and the auth gate's Basic path only accepts
 * super_user / pair-bootstrap (a flair_agent Basic login is rejected there), so
 * a Basic login as this user can't reach anything. Random + unused = safe.
 *
 * Row-level ownership stays in each resource's allow* (keyed on the verified
 * agentId); this shared user only carries the flair_agent role's table grants.
 */
export async function ensureFlairAgentUser(
  opsUrl: string,
  adminUser: string,
  adminPass: string,
): Promise<void> {
  const outcome = await ensureFlairAgentUserWith((body) => callOpsApi(opsUrl, body, adminUser, adminPass));
  if (outcome === "created") console.log(`User '${FLAIR_AGENT_USERNAME}' created ✓`);
  else console.log(`User '${FLAIR_AGENT_USERNAME}' already exists — role ensured ✓`);
}

// ─── Upgrade presence probes ──────────────────────────────────────────────────
//
// `flair upgrade` previously called `npm list -g <pkg>` to detect the installed
// version. That assumed the default npm global prefix and failed (silently,
// reporting "not installed") for mise / fnm / nvm / volta users whose prefix
// lives elsewhere — including for the running flair binary itself, which is
// clearly installed somewhere. These probes locate the package regardless of
// install path.

export function probeBinVersion(
  execFileSync: typeof import("node:child_process").execFileSync,
  bin: string,
): string | null {
  // Run the binary's --version via argv (no shell). PATH resolution still
  // happens (so we find the binary wherever npm/mise/fnm installed it),
  // but there's no shell-string to inject into. CodeQL-safe and simpler.
  try {
    const out = execFileSync(bin, ["--version"], {
      encoding: "utf-8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!out) return null;
    // Accept either "0.6.0" on its own or a line containing a semver.
    const m = out.match(/\b(\d+\.\d+\.\d+(?:[\d.a-z.-]*)?)\b/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

export function probeLibVersion(pkgName: string): string | null {
  // Resolve the package's package.json from the running flair's module graph.
  // If the lib is installed anywhere Node can see (including bundled as a
  // dep of flair itself, sibling global install, or linked workspace), this
  // finds it. If it's truly missing, require.resolve throws → null.
  try {
    const req = createRequire(import.meta.url);
    const pkgJsonPath = req.resolve(`${pkgName}/package.json`);
    const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf-8"));
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

/**
 * Read the version of an OpenClaw plugin from `~/.openclaw/extensions/<name>/package.json`.
 *
 * `flair upgrade` uses this to surface the installed `@tpsdev-ai/openclaw-flair`
 * version even though it isn't a globally-installed bin or a flair lib dep.
 * Returns null if openclaw isn't installed, the extension isn't installed, or
 * the package.json can't be parsed.
 *
 * @param extensionName — the directory name under `~/.openclaw/extensions/`
 *                        (typically the plugin name without scope, e.g. `openclaw-flair`)
 */
export function probeOpenclawPluginVersion(extensionName: string): string | null {
  try {
    // process.env.HOME first so tests can override; homedir() as fallback —
    // homedir() doesn't honor runtime HOME changes (caches at module load).
    const home = resolveHome();
    const pkgJsonPath = resolve(home, ".openclaw", "extensions", extensionName, "package.json");
    if (!existsSync(pkgJsonPath)) return null;
    const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf-8"));
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

/**
 * Per-package status for the `flair upgrade` listing — the state set, the
 * direction-aware classifier and the renderers live ONCE in
 * src/lib/upgrade-status.ts and are re-exported here so existing importers keep
 * working (flair#1778). src/commands/upgrade.ts cannot import this file, so the
 * shared definition has to live outside both.
 */
export { shouldPrintUpgradeLine, upgradeStatusSuffix };
export type { UpgradeStatus };

/**
 * Resolve the `flair upgrade` finding for flair-mcp from its ACTUAL wiring,
 * not a global-install probe (flair#1208).
 *
 * flair-mcp is zero-install via npx (#1168): a correctly-wired machine never
 * installs it globally, so the global bin/lib probe returning null is the
 * NORMAL state, not "missing". Its real installed version is the pin its wiring
 * carries (a client MCP config's args, refreshed by `flair doctor --fix`).
 *
 * Resolution order:
 *   1. Legacy global install — the bin/lib probe found a version. Honor it.
 *   2. Not wired anywhere — genuinely missing; the remedy (upgradeStatusSuffix)
 *      is `flair doctor --fix`, never `npm install -g`.
 *   3. Wired with a concrete pin — that pin IS the installed version
 *      (current / ahead / outdated by semver direction; outdated → re-pin via
 *      doctor, ahead never re-pins down — flair#1778).
 *   4. Wired but unpinned (a bare npx spec / a pre-#1143 SessionStart hook) —
 *      `npx -y` re-resolves latest every session, so the effective version IS
 *      latest → current.
 */
export function resolveFlairMcpFinding(
  globalProbe: string | null,
  latest: string,
  wiring: { wired: boolean; pinnedVersion: string | null },
): { installed: string | null; status: UpgradeStatus } {
  // 1. Legacy global install.
  if (globalProbe !== null) {
    return { installed: globalProbe, status: classifyInstalledVersion(globalProbe, latest) };
  }
  // 2. Not wired anywhere.
  if (!wiring.wired) {
    return { installed: null, status: "missing" };
  }
  // 3. Wired with a pin.
  if (wiring.pinnedVersion) {
    return {
      installed: wiring.pinnedVersion,
      status: classifyInstalledVersion(wiring.pinnedVersion, latest),
    };
  }
  // 4. Wired but unpinned — npx resolves latest on every session.
  return { installed: latest, status: "current" };
}

/**
 * Pure flag resolution for `flair upgrade`'s restart/verify defaults
 * (flair#635 decision: restart is now the default; `--no-restart` opts
 * out). `--restart` is a deprecated no-op accepted for backward compat —
 * `deprecatedRestartFlagUsed` tells the caller to print a one-time notice
 * without re-deriving the raw Commander value itself.
 *
 * Commander quirk this relies on: registering both `--restart` (plain
 * boolean) and `--no-restart` (negatable) on the same command means
 * `opts.restart` is `undefined` when neither flag is passed, `true` when
 * `--restart` is passed, and `false` when `--no-restart` is passed — so
 * `!== false` is the correct "should restart" default-true test, and
 * `=== true` isolates "the user explicitly typed the deprecated flag".
 */
export function resolveUpgradeRestartVerify(opts: { restart?: boolean; verify?: boolean }): {
  restart: boolean;
  verify: boolean;
  deprecatedRestartFlagUsed: boolean;
} {
  return {
    restart: opts.restart !== false,
    verify: opts.verify !== false,
    deprecatedRestartFlagUsed: opts.restart === true,
  };
}

/**
 * Whether `flair deploy` / `flair upgrade --target` should run the
 * post-deploy fleet convergence sweep (flair#636). Registering
 * `--no-fleet-verify` via commander leaves `opts.fleetVerify` undefined when
 * unset, `false` when the flag is passed — mirrors resolveUpgradeRestartVerify's
 * `!== false` default-true idiom above.
 */
export function shouldRunFleetVerify(opts: { fleetVerify?: boolean }): boolean {
  return opts.fleetVerify !== false;
}

/**
 * Post-sweep abort for `deploy` / `upgrade --target` (flair#988).
 * Unverifiable peers do not abort. A reachable divergence does — and the
 * sentence names that condition, never "NOT fully converged" for couldn't-check.
 */
export function fleetSweepCallerExitMessage(sweep: FleetSweepResult): string | null {
  if (!fleetSweepShouldAbort(sweep.verdict)) return null;
  return `fleet verify failed (exit ${sweep.exitCode}) — ${sweep.verdict.summary}`;
}

/**
 * Decide what to do after post-restart verification (flair#635). Pure —
 * takes the ProbeResult and the previously-installed @tpsdev-ai/flair
 * version (known from the pre-upgrade probe findings), returns the action
 * without performing any I/O.
 */
export type UpgradeVerifyAction =
  | { kind: "ok" }
  | { kind: "healthy-unverified"; reason: string }
  | { kind: "rollback"; reason: string; toVersion: string }
  | { kind: "cannot-rollback"; reason: string };

export function decideAfterVerify(result: ProbeResult, previousVersion: string | null): UpgradeVerifyAction {
  if (result.ok) return { kind: "ok" };
  const reason = result.error ?? "post-restart verification failed";
  // A HEALTHY instance whose ONLY failure was that the verifier couldn't
  // authenticate (401/403) is demonstrably UP: the public /Health answered
  // 2xx AND the server responded to the authenticated probe — it rejected our
  // credentials, it did not fail to respond. A version we couldn't READ is not
  // grounds to roll back a RUNNING instance. Rolling back here is destructive
  // AND self-defeating — the rollback's own re-verify hits the identical
  // missing-credential wall, producing the false "ROLLBACK ALSO FAILED / state
  // UNKNOWN" for an instance that was healthy the whole time. (The real
  // incident: /HealthDetail became a verified-read in flair#747, so a machine
  // with no admin-pass/agent key authenticates fine against the pre-upgrade
  // version but not post-restart — the pre-flight credential check can't
  // anticipate a version that changes /HealthDetail's auth requirement.)
  // Report it as up-but-unverified and NEVER roll back. This supersedes
  // flair#741 fix #3's "prefer the known-good version" default, which the
  // incident proved wrong for a healthy instance.
  if (isCredentialOnlyFailure(result)) return { kind: "healthy-unverified", reason };
  if (!previousVersion) return { kind: "cannot-rollback", reason };
  return { kind: "rollback", reason, toVersion: previousVersion };
}

/** Decide the final outcome after re-verifying a rollback (flair#635). Pure. */
export type RollbackVerifyAction =
  | { kind: "rolled-back" }
  | { kind: "rollback-failed"; reason: string };

export function decideAfterRollbackVerify(result: ProbeResult): RollbackVerifyAction {
  if (result.ok) return { kind: "rolled-back" };
  return { kind: "rollback-failed", reason: result.error ?? "rollback verification failed" };
}

/**
 * Order a soul key→count map for display: highest count first, ties broken
 * alphabetically for stable output. Soul entries are keyed identity facts
 * (role / project / standards / …) — this is the honest breakdown dimension.
 * (Replaced a priority breakdown that was dead telemetry — see flair#453:
 * nothing ever writes Soul.priority to anything but "standard".)
 */
export function sortSoulKeyEntries(byKey: Record<string, number>): Array<[string, number]> {
  return Object.entries(byKey ?? {}).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

// ─── First-run soul wizard ────────────────────────────────────────────────────

type SoulEntries = [string, string][];

export function templateSoul(choice: string): SoulEntries {
  const templates: Record<string, SoulEntries> = {
    "1": [
      ["role", "Pair programmer on this machine. Concise, direct, proactive about flagging risks before I hit them."],
      ["project", "(fill in: the main project or repo I'm helping with — shapes what bootstrap prioritizes)"],
      ["standards", "Match existing codebase style. Prefer editing over rewriting. Surface tradeoffs on ambiguous decisions instead of making unilateral calls."],
    ],
    "2": [
      ["role", "Team agent — operates in a shared repo and coordinates with other agents. Communicate through structured channels (PRs, issues, mail), not free-form chat."],
      ["project", "(fill in: the repo or ops flow this agent runs in)"],
      ["standards", "Keep changes minimal and reviewable. Always open PRs, never push to main. Document decisions in the issue tracker, not in agent memory."],
    ],
    "3": [
      ["role", "Research assistant. Survey sources, extract findings, write structured notes. Flag uncertainty explicitly; separate evidence from inference."],
      ["project", "(fill in: the research area or question being tracked)"],
      ["standards", "Cite sources inline. When sources disagree, surface the disagreement rather than picking a side silently. Prefer primary sources."],
    ],
  };
  return templates[choice] ?? [];
}

async function customSoulPrompts(ask: (q: string) => Promise<string>): Promise<SoulEntries> {
  const entries: SoulEntries = [];

  console.log("\n   Three fields. Press Enter on any to skip it.\n");

  console.log("   role — how the agent identifies itself and acts");
  console.log("     \"Senior dev, concise and direct\"");
  console.log("     \"Data-engineering sidekick, SQL-first\"");
  console.log("     \"PM assistant — asks clarifying questions before writing specs\"");
  const role = await ask("   > ");
  if (role.trim()) entries.push(["role", role.trim()]);

  console.log("\n   project — what the agent is currently focused on");
  console.log("     \"LifestyleLab — building Flair and TPS\"");
  console.log("     \"Legal discovery review, Q2 contracts\"");
  console.log("     \"Personal automation scripts in Bash + Python\"");
  const project = await ask("   > ");
  if (project.trim()) entries.push(["project", project.trim()]);

  console.log("\n   standards — communication or coding preferences that should persist");
  console.log("     \"No emojis. Match existing style. Ask before risky ops.\"");
  console.log("     \"Always cite sources. Flag uncertainty explicitly.\"");
  console.log("     \"Typescript strict mode. Prefer composition over inheritance.\"");
  const standards = await ask("   > ");
  if (standards.trim()) entries.push(["standards", standards.trim()]);

  return entries;
}

async function editEntries(ask: (q: string) => Promise<string>, entries: SoulEntries): Promise<SoulEntries> {
  console.log("\n   Press Enter to keep each default, or type a replacement:");
  const result: SoulEntries = [];
  for (const [key, def] of entries) {
    const preview = def.length > 60 ? def.slice(0, 57) + "..." : def;
    console.log(`\n   ${key} [keep: ${preview}]`);
    const input = (await ask("   > ")).trim();
    result.push([key, input || def]);
  }
  return result;
}

export function parseSoulJson(raw: string): SoulEntries {
  const jsonMatch = raw.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error("no JSON object found in input");
  const parsed = JSON.parse(jsonMatch[0]);
  const entries: SoulEntries = [];
  if (parsed.role) entries.push(["role", String(parsed.role).trim()]);
  if (parsed.project) entries.push(["project", String(parsed.project).trim()]);
  if (parsed.standards) entries.push(["standards", String(parsed.standards).trim()]);
  if (entries.length === 0) throw new Error("JSON had no role/project/standards keys");
  return entries;
}

async function runSoulWizard(agentId: string): Promise<SoulEntries> {
  const { createInterface } = await import("node:readline");
  const rl = createInterface({ input: process.stdin, output: process.stdout });

  // Buffered ask: collects rapid input (pasted text) into one answer.
  // Waits 200ms after last line before resolving, so pasted multiline
  // blocks are captured as a single answer instead of spilling across prompts.
  const ask = (q: string): Promise<string> => new Promise(resolve => {
    let buffer = "";
    let timer: ReturnType<typeof setTimeout> | null = null;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      rl.removeListener("line", onLine);
      resolve(buffer.trim());
    };
    const onLine = (line: string) => {
      buffer += (buffer ? "\n" : "") + line;
      if (timer) clearTimeout(timer);
      timer = setTimeout(finish, 200);
    };
    process.stdout.write(q);
    rl.on("line", onLine);
  });

  console.log("\n🎭 Agent personality setup");
  console.log("   Soul entries shape what every future session starts with.\n");
  console.log("   What best describes this agent?");
  console.log("     (1) Solo developer — helps you with code on this machine");
  console.log("     (2) Team agent — runs in a shared repo / ops flow");
  console.log("     (3) Research assistant — surveys sources, writes notes");
  console.log("     (4) Draft from Claude — paste a Claude-generated JSON draft");
  console.log("     (5) Custom — I'll prompt for each field with examples");
  console.log("     (s) Skip — set up later; `flair doctor` will nudge\n");

  const choice = (await ask("   Choice [1-5/s]: ")).trim().toLowerCase();

  let entries: SoulEntries = [];

  if (choice === "s" || choice === "skip") {
    rl.close();
    return [];
  } else if (choice === "1" || choice === "2" || choice === "3") {
    entries = templateSoul(choice);
    console.log("\n   Template draft:");
    for (const [k, v] of entries) console.log(`     ${k}: ${v}`);
    const edit = (await ask("\n   Edit before saving? [y/N]: ")).trim().toLowerCase();
    if (edit === "y" || edit === "yes") {
      entries = await editEntries(ask, entries);
    }
  } else if (choice === "4") {
    console.log("\n   Paste this prompt into your Claude session:");
    console.log("   ─────────────────────────────────────────────────────────────");
    console.log(`   Generate a JSON object with keys "role", "project", and`);
    console.log(`   "standards" suitable as Flair soul entries for an agent with`);
    console.log(`   id "${agentId}" operating in my current context. Each value`);
    console.log(`   should be 1-2 specific sentences that shape behavior. Output`);
    console.log(`   only the JSON object, no prose.`);
    console.log("   ─────────────────────────────────────────────────────────────\n");
    console.log("   Paste the resulting JSON below:");
    const raw = await ask("   > ");
    try {
      entries = parseSoulJson(raw);
      console.log("\n   Parsed draft:");
      for (const [k, v] of entries) console.log(`     ${k}: ${v}`);
      const edit = (await ask("\n   Edit before saving? [y/N]: ")).trim().toLowerCase();
      if (edit === "y" || edit === "yes") {
        entries = await editEntries(ask, entries);
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.log(`\n   Couldn't parse JSON (${message}). Falling back to custom prompts.`);
      entries = await customSoulPrompts(ask);
    }
  } else {
    // Custom (5) or unrecognized input — route to custom prompts
    entries = await customSoulPrompts(ask);
  }

  rl.close();
  return entries.filter(([, v]) => v.trim().length > 0);
}

// ─── Program ─────────────────────────────────────────────────────────────────

// This CLI's own version. Resolution lives in src/lib/mcp-spec.ts so that the
// client-wiring code (src/install/clients.ts) shares ONE definition of both
// the version and the MCP spec derived from it — see flair#907 for what
// happened when the pin lived next to a single call site.
const __pkgVersion = flairCliVersion();

// mcpServerSpec now lives in src/lib/mcp-spec.ts alongside the version
// resolution it depends on, so every writer shares it. Re-exported here
// because it is part of this module's public surface (tests and callers
// import it from src/cli.ts).
export { mcpServerSpec };

const program = new Command();
program.name("flair").version(__pkgVersion, "-v, --version");

// flair#926: an option declared on a parent is consumed by the PARENT even when
// it appears after a subcommand name, so a subcommand must NOT redeclare one —
// the duplicate never receives a value, it only makes the flag look local.
// Removing those duplicates would have hidden working flags from the
// subcommand's help, so the help is taught to show inherited options instead.
// This is commander's own answer to the problem, and it applies to every
// subcommand at once rather than one hand-maintained list of exceptions.
program.configureHelp({ showGlobalOptions: true });

// ─── CLI↔server version handshake (flair#695 §B) ────────────────────────────
// Every command invocation gets a cheap, cached (~60s), short-timeout check
// of the running server's version against this CLI's own — catches the
// bare-npm-upgrade trap where `npm i -g @tpsdev-ai/flair@latest` swaps the
// CLI binary but the already-running Harper daemon keeps serving the OLD
// code until `flair restart`. `doctor` is excluded here — it already prints
// a richer version triple (CLI/installed, running, latest-published) plus
// migration state, so a global hook nudge on top of that would be
// redundant noise on the one command whose whole job is this exact report.
// flair#3232: record this command's --ops-port / --ops-target for credentialOpsUrl.
program.hook("preAction", (_thisCommand, actionCommand) => {
  const opts = (actionCommand.optsWithGlobals?.() ?? {}) as { opsPort?: unknown; opsTarget?: unknown };
  commandOpsFlags = {
    ...(typeof opts.opsPort === "string" || typeof opts.opsPort === "number" ? { opsPort: String(opts.opsPort) } : {}),
    ...(typeof opts.opsTarget === "string" && opts.opsTarget !== "" ? { opsTarget: opts.opsTarget } : {}),
  };
});

program.hook("preAction", async (_thisCommand, actionCommand) => {
  if (actionCommand.name() === "doctor") return;
  // flair#2887: `help` only prints. Skip the handshake probe so showing help
  // never reaches the server.
  if (actionCommand.name() === "help") return;
  // flair#2034 §2: `status` reports the server's version itself, next to this
  // CLI's and the install tree that serves it, and decides the advice from
  // that one comparison — a second, tree-blind "run: flair restart" line here
  // is the hint that used to contradict it.
  if (actionCommand.name() === "status" && actionCommand.parent === program) return;
  // Interactive-only: this is a pure stderr UX nudge for a human at a
  // terminal ("bare-npm users must not get stuck"), not a machine-consumed
  // signal — it never changes exit codes or stdout. Gating on TTY means a
  // piped/scripted/CI invocation (and every existing test that spawns the
  // CLI against a mock server) never pays the extra network round trip,
  // which matters beyond latency: several unit tests spawn this CLI against
  // a single-shot mock HTTP server asserting on exactly one received
  // request (e.g. test/unit/presence-set.test.ts) — an unconditional extra
  // GET /Health here would silently consume that slot and break them.
  if (!process.stdout.isTTY) return;
  try {
    const opts = (actionCommand.opts?.() ?? {}) as { port?: string | number };
    const serverUrl = `http://127.0.0.1:${resolveHttpPort(opts)}`;
    // Cache key component: prefer the server's own ROOTPATH if this shell
    // happens to have it set (operating a non-default Harper instance
    // root), else fall back to Flair's own resolved data directory — same
    // "which local install is this" identity every other doctor/status
    // check already keys off, so a stale cache from a since-reinstalled
    // instance sharing the same port never bleeds into a fresh one.
    const rootPath = process.env.ROOTPATH ?? defaultDataDir();
    const result = await checkServerHandshake(__pkgVersion, rootPath, serverUrl);
    const nudge = formatHandshakeNudge(result);
    if (nudge) console.error(`⚠️  ${nudge}`);
  } catch {
    // NEVER block or fail the underlying command over this check.
  }
});

// ─── flair init ────────────────────────────────────────────────────────────
// Command registration lives in src/commands/init.ts (flair#1636).
// Bind shared cli-locals first so the extracted module never imports this file at runtime.
bindInitCli({
  api,
  b64url,
  buildOperationsApiConfig,
  defaultDataDir,
  defaultLaunchAgentsDir,
  ensureFlairAgentRole,
  ensureFlairAgentUser,
  ensureFlairPairInitiatorRole,
  FLAIR_AGENT_USERNAME,
  flairPackageDir,
  harperBin,
  harperConfigPath,
  launchdLabel,
  launchdPlistPath,
  opsNetworkPortValue,
  persistDefaultInstallCoordinates,
  privKeyPath,
  provisionFabric,
  pubKeyPath,
  readyOpsSocketPosture,
  reconcileFederationInstanceViaOpsApi,
  repointMainServiceUnit,
  resolveHttpPort,
  writeAdminPassFile,
  proveAdminPassAgainstInstance,
  loopbackOpsUrl,
  resolveOpsBindHost,
  resolveHttpBindFor,
  resolveOpsPort,
  resolveOpsTarget,
  resolveOpsUrlFromTarget,
  resolveTarget,
  runSoulWizard,
  seedAgentWithLocalHome,
  seedFederationInstanceViaOpsApi,
  readOccupiedListener,
  resolveInstanceServingPid,
  shouldShowInlineSecretWarning,
  verifyAuditLog,
  verifySemanticSearch,
  verifyHttpListenerOwnershipAfterStart,
  recordedHttpOwnerPid,
  waitForHealth,
  writeDaemonSidecar,
  registerInitLaunchdService,
  initLaunchdExitCode,
  MQTT_DISABLED_CONFIG,
  STARTUP_TIMEOUT_MS,
});
registerInit(program);

// ─── flair agent ─────────────────────────────────────────────────────────────
// Command group lives in src/commands/agent.ts (flair#1630). Bind shared helpers
// first so the extracted module never imports this file.
bindAgentCli({
  api,
  b64url,
  privKeyPath,
  pubKeyPath,
  shouldShowInlineSecretWarning,
  resolveHttpPort,
  resolveOpsPort,
  resolveAgentHomeTarget,
  resolveEffectiveOpsUrl,
  agentRecordIsAdmin,
});
registerAgent(program);


// ─── flair keys ────────────────────────────────────────────────────────────────
// Command group lives in src/commands/keys.ts (flair#1629). Bind shared helpers
// first so the extracted module never imports this file.
bindKeysCli({
  checkAgentRegistered,
  probeFlairReachable,
  resolveBaseUrl,
  resolveOpsPort,
  resolveHttpPort,
  readPortFromHarperConfig,
});
registerKeys(program);


// ─── flair hook ──────────────────────────────────────────────────────────────
// Command group lives in src/commands/hook.ts (flair#1627). Bind shared helpers
// first so the extracted module never imports this file.
bindHookCli({
  resolveBaseUrl,
});
registerHook(program);

// ─── flair mcp ───────────────────────────────────────────────────────────────
// Command group lives in src/commands/mcp.ts (flair#1625). Bind shared helpers
// first so the extracted module never imports this file.
bindMcpCli({
  resolveOpsPort,
  privKeyPath,
  pubKeyPath,
  b64url,
});
registerMcp(program);

// ─── flair principal ─────────────────────────────────────────────────────────
// Command group lives in src/commands/principal.ts (flair#1632). Bind shared
// helpers first so the extracted module never imports this file.
bindPrincipalCli({
  api,
  b64url,
  privKeyPath,
  pubKeyPath,
  relativeTime,
  resolveOpsPort,
  resolveHttpPort,
  resolveAgentHomeTarget,
});
registerPrincipal(program);


// ─── flair idp ───────────────────────────────────────────────────────────────
// Command group lives in src/commands/idp.ts (flair#1626). Bind shared helpers
// first so the extracted module never imports this file.
bindIdpCli({
  resolveOpsPort,
  api,
});
registerIdp(program);

// ─── flair grant / revoke ─────────────────────────────────────────────────────
// Commands live in src/commands/grant.ts (flair#1636). Bind shared cli-locals
// first so the extracted module never imports this file.
bindGrantCli({
  resolveHttpPort,
  resolveOpsPort,
  resolveAdminUser,
});
registerGrant(program);

// ─── flair integrity ──────────────────────────────────────────────────────────
// Command group lives in src/commands/integrity.ts (flair#2213). Bind shared
// helpers first so the extracted module never imports this file.
bindIntegrityCli({
  resolveOpsPort,
  resolveAdminUser,
});
registerIntegrity(program);

// ─── flair federation ────────────────────────────────────────────────────────
// Command group lives in src/commands/federation.ts (flair#1620). Bind shared
// helpers first so the extracted module never imports this file.
bindFederationCli({
  api,
  resolveTarget,
  resolveBaseUrl,
  resolveEffectiveOpsUrl,
  resolveOpsPort,
  addSharedCredentialOptions,
  addSharedIdentityOption,
  shouldShowInlineSecretWarning,
  requireFlairPairInitiatorRole,
  reconcileFederationInstanceViaOpsApi,
});
registerFederation(program);

// ─── flair rem ───────────────────────────────────────────────────────────────
// Command group lives in src/commands/rem.ts (flair#1623). Bind shared
// helpers first so the extracted module never imports this file.
bindRemCli({
  api,
  resolveOpsPort,
  credentialOpsPort,
  addSharedCredentialOptions,
  readPortFromConfig,
  resolveHttpPort,
  resolveOpsUrlFromTarget,
  resolveAgentHomeTarget,
  INSTANCE_TARGET_REMEDY,
  humanBytes,
  relativeTime,
  DEFAULT_PORT,
  pkgVersion: __pkgVersion,
});
registerRem(program);

function humanBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function relativeTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const ago = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ago) || ago < 0) return "—";
  const mins = Math.floor(ago / 60000);
  const hrs = Math.floor(ago / 3600000);
  const days = Math.floor(ago / 86400000);
  return days > 0 ? `${days}d ago` : hrs > 0 ? `${hrs}h ago` : mins > 0 ? `${mins}m ago` : "just now";
}

// flair#1183: `signingAgentIdOverride` lets a calling command that already
// resolved a signing identity via the canonical seam (resolveSigningAgentId)
// pass it in, so this verified read signs as the SAME agent the rest of the
// command does. Undefined = resolve locally via the legacy flag>env pair (all
// other callers, unchanged).
async function fetchHealthDetail(opts: { port?: string; url?: string; target?: string; agent?: string }, signingAgentIdOverride?: string | null, signingAgentSource?: SigningIdentitySource): Promise<{
  healthy: boolean;
  baseUrl: string;
  healthData: any | null;
  /** The base URL whose /Health probe got a 401 response, when no probed /Health succeeded. */
  unauthorizedUrl: string | null;
  /** The agent and key file whose signed /HealthDetail request got a 2xx answer after a refused credential (flair#3232). */
  detailSigner?: AgentSigner;
}> {
  let baseUrl = resolveBaseUrl(opts);
  let healthy = false;
  let healthData: any = null;
  // flair#3232: /Health is public on a current Flair, so these requests carry
  // no credential, and a 401 is not retried with one. A 401 is reported as
  // a 401 only when no probed /Health succeeds.
  let unauthorizedUrl: string | null = null;
  let detailSigner: AgentSigner | undefined;

  try {
    const res = await fetch(`${baseUrl}/Health`, { signal: AbortSignal.timeout(5000) });
    healthy = res.ok;
    if (res.status === 401) unauthorizedUrl = baseUrl;
  } catch { /* unreachable */ }

  // flair#1719: the resolved URL for the default install comes from Harper's
  // boot record, which can be stale relative to ~/.flair/config.yaml. If that
  // port is dead and the configured port has a live daemon, treat the
  // configured port as the resolved URL rather than reporting the stale one
  // unreachable (and then telling the user to edit a config that is correct).
  if (!healthy) {
    const altPort = alternateConfiguredLocalPort(opts);
    if (altPort !== null) {
      const altUrl = `http://127.0.0.1:${altPort}`;
      try {
        const res = await fetch(`${altUrl}/Health`, { signal: AbortSignal.timeout(5000) });
        if (res.ok) {
          baseUrl = altUrl;
          healthy = true;
          unauthorizedUrl = null;
        } else if (res.status === 401 && unauthorizedUrl === null) {
          unauthorizedUrl = altUrl;
        }
      } catch { /* configured port also unreachable — fall through to the primary */ }
    }
  }

  if (healthy) {
    // flair#747: /HealthDetail is a verified-read (any registered agent, not
    // just admins — see verifyAuthedGet's doc). Previously this tried the
    // --agent/FLAIR_AGENT_ID key FIRST and admin-pass env only as a manual
    // second attempt, with no admin-pass-FILE leg and no floor at all when
    // no --agent was given — exactly the flair#741 gap, on the `status`
    // command family specifically. Now routed through the shared resolver:
    // env admin-pass > pinned agent key (if --agent/FLAIR_AGENT_ID given) >
    // ~/.flair/admin-pass file > the Ed25519 floor (any registered key) when
    // nothing else resolved.
    try {
      healthData = await authedRequest("GET", "/HealthDetail", undefined, {
        baseUrl,
        opsUrl: credentialOpsUrl(baseUrl),
        agentId: signingAgentIdOverride !== undefined
          ? (signingAgentIdOverride ?? undefined)
          : (opts.agent || process.env.FLAIR_AGENT_ID),
        agentIdSource: signingAgentSource,
        onSignedFallback: (signer) => { detailSigner = signer; },
      });
    } catch (err) {
      // No credential tier resolved a verified read — healthData stays
      // null; callers already render an "unauthenticated" / limited view. A
      // credential the guard refused is named, so that view is not mistaken
      // for an instance that rejected the credential (flair#3232).
      if (err instanceof InstanceGuardRefusal) console.error(`Warning: ${err.message}`);
    }
  }

  return { healthy, baseUrl, healthData, unauthorizedUrl, detailSigner };
}

// ─── flair status ────────────────────────────────────────────────────────────
// Command registration lives in src/commands/status.ts (flair#1636).
// Bind shared cli-locals first so the extracted module never imports this file.
bindStatusCli({
  fetchHealthDetail,
  humanBytes,
  relativeTime,
  resolveSigningAgentId,
  sortSoulKeyEntries,
  defaultDataDir,
  readHarperConfig,
  readPortFromConfig,
  resolveHttpPort,
  assessInstallTree,
  credentialOpsUrl: (baseUrl: string) => credentialOpsUrl(baseUrl),
  __pkgVersion,
});
registerStatus(program);

// ─── Fabric credential resolution (flair deploy / flair upgrade --target) ──
//
// Both commands accept Fabric admin credentials the same three ways: inline
// flags (--fabric-user/--fabric-password — leak to shell history and `ps`
// for the life of the process), a mode-checked --fabric-password-file
// (mirrors --admin-pass-file's file idiom, see readSecretFileSecure above),
// or the FABRIC_USER/FABRIC_PASSWORD env vars. Centralized here so the two
// call sites (runFabricUpgrade below, and `flair deploy`'s action) can't
// drift on precedence or warning wording.
//
// Password precedence: --fabric-password (inline) > --fabric-password-file
// > FABRIC_PASSWORD env. Both explicit, per-invocation sources (inline
// flag, file flag) outrank env, because an env var can be a stale/ambient
// value left over from an earlier shell session rather than something the
// operator actually intended for THIS invocation. Between the two explicit
// sources, inline wins when both are given — matching this CLI's general
// "flag beats everything" precedent elsewhere (resolveBaseUrl/
// resolveHttpPort: --target/--port always outrank their env equivalents) —
// but a warning is returned so a stray leftover --fabric-password doesn't
// silently shadow a safer --fabric-password-file the operator meant to use
// instead of it.
//
// Username has no file-based option: a username isn't a secret that needs
// disk-permission protection. But inline --fabric-user is still recon — it
// confirms a valid login name to anyone who can read `ps` or shell history —
// so it gets the same inline-only warning as inline --fabric-password.
export interface FabricCredentialResolution {
  fabricUser: string | undefined;
  fabricPassword: string | undefined;
  warnings: string[];
}

export function resolveFabricCredentials(opts: {
  fabricUser?: string;
  fabricPassword?: string;
  fabricPasswordFile?: string;
}): FabricCredentialResolution {
  const warnings: string[] = [];

  if (opts.fabricUser && !process.env.FABRIC_USER) {
    warnings.push(
      "warning: --fabric-user passed inline. Consider FABRIC_USER env — " +
        "a login name in shell history/ps is recon."
    );
  }
  const fabricUser = opts.fabricUser ?? process.env.FABRIC_USER;

  let fabricPassword: string | undefined;
  if (opts.fabricPassword) {
    if (opts.fabricPasswordFile) {
      warnings.push(
        "warning: --fabric-password (inline) takes precedence over --fabric-password-file " +
          "when both are given. Pass --fabric-password-file alone to keep the secret out of shell history."
      );
    }
    if (!process.env.FABRIC_PASSWORD) {
      warnings.push(
        "warning: --fabric-password leaks to shell history. Prefer FABRIC_PASSWORD env or --fabric-password-file."
      );
    }
    fabricPassword = opts.fabricPassword;
  } else if (opts.fabricPasswordFile) {
    fabricPassword = readSecretFileSecure(opts.fabricPasswordFile, "--fabric-password-file");
  } else {
    fabricPassword = process.env.FABRIC_PASSWORD;
  }

  return { fabricUser, fabricPassword, warnings };
}

/**
 * Stamp the data directory with the currently-installed Harper engine version
 * (flair#1047). Called after every successful boot — start, restart, upgrade.
 * Best-effort: a failure to stamp is not a boot failure.
 */
function stampEngineVersionIfRunning(dataDir: string): void {
  try {
    const version = readInstalledHarperVersion(flairPackageDir());
    if (version) writeEngineVersionStamp(dataDir, version);
  } catch { /* best-effort — stamp failure must not prevent boot */ }
}

// ─── flair upgrade ────────────────────────────────────────────────────────────
// Command registration lives in src/commands/upgrade.ts (flair#1636).
// Bind shared cli-locals first so the extracted module never imports this file.
bindUpgradeCli({
  assessInstallTree,
  decideAfterRollbackVerify,
  decideAfterVerify,
  defaultDataDir,
  doctorRunAfterUpgrade,
  flairPackageDir,
  fleetSweepCallerExitMessage,
  gatherDaemonEvidence,
  humanBytes,
  isCredentialOnlyFailure,
  observeLaunchdManagement,
  printVerifiedSummary,
  probeBinVersion,
  probeLibVersion,
  probeOpenclawPluginVersion,
  relativeTime,
  resolveFabricCredentials,
  resolveEffectiveOpsUrl,
  resolveFlairMcpFinding,
  resolveHttpPort,
  resolveInstalledFlairCli,
  resolveInstanceServingPid,
  resolveUpgradeRestartVerify,
  restartAfterUpgrade,
  runPackageInstall: (spec: string) => {
    execFileSync("npm", ["install", "-g", spec], { stdio: "pipe" });
  },
  applyPlainTreeUpgrade,
  shouldPrintUpgradeLine,
  shouldRunFleetVerify,
  startFlairProcess,
  stopFlairProcess,
  upgradeStatusSuffix,
  verifyAuthedGet,
  STARTUP_TIMEOUT_MS,
});
registerUpgrade(program);

// ─── daemon liveness machine (flair#1454) ────────────────────────────────────
//
// The pure classifier lives in src/lib/daemon-liveness.ts. These adapters are
// the only places that touch the real filesystem, network, or a process, so
// every classifier branch is unit-testable without a daemon. External tools
// (lsof/ss/ps) never decide the five-state verdict: lsof absence is not
// "not running". lsof MAY gate the #1454 sidecar self-heal when present —
// a listener pid that is not the launched instance is NOT healed
// (flair#1478). Absence of lsof skips that bind; it does not fail it.

/** A pidfile/sidecar read that refuses to follow a symlink (O_NOFOLLOW). */
type NoFollowRead =
  | { kind: "absent" }
  | { kind: "unreadable"; reason: string }
  | { kind: "present"; content: string };

/**
 * Read a file with O_NOFOLLOW so a symlink planted at the pidfile/sidecar path
 * cannot redirect the read (flair#1454 decision 6). `readFileSync` has no such
 * flag, so this opens the fd first and reads from it. With `maxBytes`, the open
 * adds O_NONBLOCK, so opening a FIFO does not wait for a writer, and the read
 * accepts only a regular file of at most that size; any other file that opens
 * is unreadable.
 */
function readFileNoFollow(path: string, maxBytes?: number): NoFollowRead {
  let fd: number;
  const flags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (maxBytes === undefined ? 0 : fsConstants.O_NONBLOCK);
  try {
    fd = openSync(path, flags);
  } catch (err: any) {
    if (err?.code === "ENOENT") return { kind: "absent" };
    if (err?.code === "ELOOP") return { kind: "unreadable", reason: `${path} is a symbolic link` };
    return { kind: "unreadable", reason: `cannot open ${path}: ${err?.code ?? err?.message}` };
  }
  try {
    const content = maxBytes === undefined ? readFileSync(fd, "utf-8") : readBoundedRegularFile(fd, maxBytes);
    return { kind: "present", content };
  } catch (err: any) {
    return { kind: "unreadable", reason: `cannot read ${path}: ${err?.code ?? err?.message}` };
  } finally {
    try { closeSync(fd); } catch { /* already closed */ }
  }
}

/**
 * Refuse to trust a data dir that is a symlink or world-writable (flair#1454
 * decision 6). Returns a reason, or null when the dir is safe (or absent — a
 * missing dir is "no data", not "unsafe"; the pidfile read reports absent).
 * The writer refuses a group-writable dir too. The reader accepts it, or an upgrade
 * could not stop the server that 0.64.0 recorded in such a dir (flair#3585).
 */
function checkDataDirSafe(dataDir: string, refused = 0o002): string | null {
  try {
    return dataDirFault(dataDir, lstatSync(dataDir), refused);
  } catch {
    return null;
  }
}

/**
 * Read `hdb.pid` (O_NOFOLLOW, O_NONBLOCK, a regular file of at most 32 bytes,
 * a decimal pid from 1 to 2147483647) into a `PidfileRead`.
 */
function readPidfile(dataDir: string): PidfileRead {
  const r = readFileNoFollow(join(dataDir, "hdb.pid"), PIDFILE_MAX_BYTES);
  if (r.kind !== "present") return r;
  const n = parsePidFileValue(r.content.trim());
  if (n === null) {
    return { kind: "unreadable", reason: `${join(dataDir, "hdb.pid")} does not contain a valid pid` };
  }
  return { kind: "present", pid: n };
}

/** Read `flair-daemon.json` (O_NOFOLLOW) into a `SidecarRead`. */
export function readSidecar(dataDir: string): SidecarRead {
  const r = readFileNoFollow(join(dataDir, "flair-daemon.json"));
  if (r.kind !== "present") return r;
  const parsed = parseSidecarJson(r.content);
  if (parsed === null) {
    return { kind: "unreadable", reason: `${join(dataDir, "flair-daemon.json")} is malformed` };
  }
  return { kind: "present", ...parsed };
}

export const DARWIN_STATE_READ_TIMEOUT_MS = 5_000;
const DARWIN_STATE_READ_MIN_MS = 1_000;
type StateReadErrorHandler = (error: unknown, timeoutMs: number) => void;

function readDarwinProcessState(pid: number, timeoutMs: number, onReadError?: StateReadErrorHandler): string | null {
  try {
    const out = execFileSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], {
      encoding: "utf-8",
      env: { ...(process.env as Record<string, string>), LC_ALL: "C" },
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out.length > 0 ? out[0] : null;
  } catch (error) {
    onReadError?.(error, timeoutMs);
    return null;
  }
}

/**
 * The kernel's state character for an existing pid, or null when it cannot be
 * read (flair#2313). Linux reads field 3 of `/proc/<pid>/stat`; Darwin reads the
 * first character of `/bin/ps -o stat=` (flair#2330). A read failure returns
 * null — the caller treats that as "not exited", never as exited (fail safe).
 */
function readProcessState(pid: number, timeoutMs: number, onReadError?: StateReadErrorHandler): string | null {
  if (process.platform === "linux") {
    try { return parseProcStatState(readFileSync(`/proc/${pid}/stat`, "utf-8")); } catch { return null; }
  }
  if (process.platform === "darwin") return readDarwinProcessState(pid, timeoutMs, onReadError);
  return null;
}

/**
 * Process liveness: alive / gone (ESRCH or zombie) / eperm (another user's) /
 * unknown.
 *
 * Signal 0 says the pid EXISTS, which is not the same as running: an exited
 * child whose parent has not reaped it is a zombie (state `Z`, `<defunct>`) that
 * still answers signal 0. After the signal-0 probe succeeds, read the process
 * state and report a zombie as `gone`, so `flair doctor`'s stop wait stops
 * waiting on a process that has already exited (flair#2313). An unreadable
 * state stays `alive` unless a re-probe reports ESRCH — a read failure must
 * never report a live process as exited.
 *
 * The state reader is injectable so the unreadable and retried branches are
 * unit-testable without a real unreadable process.
 */
export function probePidLiveness(
  pid: number,
  readState: (pid: number, timeoutMs: number, onReadError?: StateReadErrorHandler) => string | null = readProcessState,
  deadlineMs: number = Infinity,
  onReadError?: StateReadErrorHandler,
): PidLiveness {
  try {
    process.kill(pid, 0);
  } catch (err: any) {
    // `gone` ONLY for ESRCH. Any other errno (EINVAL, EACCES, ...) is `unknown`,
    // which must never be read as "gone" — that is the whole point of the
    // classifier's unknown state (flair#2055).
    return livenessFromKillError(err?.code);
  }
  let state: string | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) break;
    const timeoutMs = Math.min(DARWIN_STATE_READ_TIMEOUT_MS, Math.max(DARWIN_STATE_READ_MIN_MS, remainingMs));
    state = readState(pid, timeoutMs, onReadError);
    if (state !== null) break;
  }
  if (state === null) {
    // The pid can exit between the signal-0 probe and the state reads: signal 0
    // then says it exists while the reads find nothing. Re-probe the pid; ESRCH
    // is evidence it is gone, where an unreadable state alone stays fail-safe.
    try {
      process.kill(pid, 0);
    } catch (err: any) {
      if (err?.code === "ESRCH") return { kind: "gone" };
    }
    return { kind: "alive" };
  }
  return isExitedState(state) ? { kind: "gone" } : { kind: "alive" };
}

/**
 * Poll the process-liveness probe for `pid` until it reports `gone` or
 * `deadlineMs` passes; return whether `gone` was read and the last read
 * (flair#2330). This is `flair doctor`'s stop wait.
 *
 * If both state reads fail and the pid still answers signal 0, that poll stays
 * `alive`; an ESRCH at the re-probe reports it `gone`.
 * Check expiry before each read; an admitted read gets at least 1s to finish.
 * Readers honoring their timeout allow deadline + 1s, plus scheduling and subprocess overhead.
 */
export async function waitForPidGone(
  pid: number,
  deadlineMs: number,
  readState: (pid: number, timeoutMs: number, onReadError?: StateReadErrorHandler) => string | null = readProcessState,
  pollMs: number = HEALTH_POLL_INTERVAL_MS,
  onReadError?: StateReadErrorHandler,
): Promise<{ gone: boolean; last: PidLiveness }> {
  let last: PidLiveness = { kind: "unknown", reason: "the stop deadline passed before a probe" };
  while (Date.now() < deadlineMs) {
    last = probePidLiveness(pid, readState, deadlineMs, onReadError);
    if (last.kind === "gone") return { gone: true, last };
    if (Date.now() >= deadlineMs) return { gone: false, last };
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(pollMs, remaining)));
  }
  return { gone: false, last };
}

/**
 * The health probe (flair#1478): ok only when the response is 2xx AND the
 * body is flair's /Health shape. A decoy that answers 200 is `foreign`,
 * not healed.
 *
 * flair#2485: the probe answers only for the port it probed. `redirect:
 * "manual"` stops it following a 3xx — a redirect from this port is a
 * response that is not a Flair health answer (`foreign`), so a port that
 * merely forwards elsewhere is never reported as ours (a followed redirect
 * could land on a Flair instance on another port and pass the fingerprint).
 */
async function probeHealth(port: number): Promise<HealthResult> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/Health`, { redirect: "manual", signal: AbortSignal.timeout(2000) });
    let body: unknown;
    try { body = await res.json(); } catch { body = null; }
    return classifyHealthProbe({ kind: "response", status: res.status, body });
  } catch (err: any) {
    const code = err?.cause?.code ?? err?.code;
    return classifyHealthProbe({ kind: "network-error", code });
  }
}

/**
 * The adopt stop path's port-free probe (stopDirectProcessForAdopt). It
 * classifies the response with classifyHealthProbe, as probeHealth does, and
 * returns `unreachable` after 2 s or at `deadline`, whichever comes first.
 * Exported for tests.
 *
 * flair#2485: like probeHealth, it answers only for the port it probed —
 * `redirect: "manual"` stops it following a 3xx, so a redirect from this port
 * is a response that is not a Flair health answer (`foreign`).
 */
export async function probeHealthBeforeDeadline(port: number, deadline: number): Promise<HealthResult> {
  const timeoutMs = Math.min(2000, deadline - Date.now());
  if (timeoutMs <= 0) return { kind: "unreachable" };
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<HealthResult>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ kind: "unreachable" });
    }, timeoutMs);
  });
  const observe = async (): Promise<HealthResult> => {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/Health`, { redirect: "manual", signal: controller.signal });
      let body: unknown;
      try { body = await res.json(); } catch { body = null; }
      return classifyHealthProbe({ kind: "response", status: res.status, body });
    } catch (err: any) {
      const code = err?.cause?.code ?? err?.code;
      return classifyHealthProbe({ kind: "network-error", code });
    }
  };
  try { return await Promise.race([observe(), timeout]); }
  finally { clearTimeout(timer!); }
}

/**
 * PIDs LISTENING on `port` via `lsof -ti :<port> -sTCP:LISTEN`, or null
 * when lsof is absent / unusable. Empty array means lsof ran and saw no
 * listener — treated as unavailable by classifyPortOwner (do not
 * false-red a real daemon because lsof missed). Non-empty without the
 * launched pid is the stale/foreign holder #1478 refuses to heal.
 */
function resolveListenerPids(port: number): number[] | null {
  try {
    const out = execFileSync("lsof", ["-ti", `:${port}`, "-sTCP:LISTEN"], {
      encoding: "utf-8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return parseListeningPids(out, process.pid);
  } catch (err: any) {
    if (err?.code === "ENOENT") return null;
    if (typeof err?.status === "number") return [];
    return null;
  }
}

function canonicalizeExistingPath(p: string): string {
  try {
    return realpathSync(resolve(p));
  } catch {
    return resolve(p);
  }
}

/**
 * ROOTPATH for daemon sidecar recovery (flair#1454 / #1478).
 *
 * Linux reads `/proc/<pid>/environ`. Every other platform, including macOS,
 * is "could not read". Init's occupied-listener check uses
 * `readInitListenerRootPath` instead — a `ps` parse must not feed this
 * self-heal path.
 */
function readProcessRootPath(pid: number): { rootPath: string | null; environReadable: boolean } {
  if (process.platform === "linux") {
    try {
      const raw = readFileSync(`/proc/${pid}/environ`, "utf-8");
      return { rootPath: extractRootPath(parseNullSeparatedEnviron(raw)), environReadable: true };
    } catch {
      return { rootPath: null, environReadable: false };
    }
  }
  return { rootPath: null, environReadable: false };
}

/**
 * Test seam for the pre-auth observation. When set, pid and ROOTPATH reads
 * replace `lsof` and `/proc` so a test can name a listener without the
 * host's tools. Production leaves this unset. Never a reason to offer
 * `flair stop`.
 */
let occupiedListenerLookupForTests: OccupiedListenerLookup | null = null;

export function setOccupiedListenerLookupForTests(lookup: OccupiedListenerLookup | null): void {
  occupiedListenerLookupForTests = lookup;
}

/**
 * Init compares the HTTP holders around a creation POST on a 401.
 * ROOTPATH comes from init's Linux `/proc` reader,
 * not the sidecar reader. An unreadable directory is omitted. Never signals.
 */
function readOccupiedListener(port: number): OccupiedHarperListener {
  const lookup = occupiedListenerLookupForTests ?? {
    pids: resolveListenerPids,
    rootPath: readInitListenerRootPath,
  };
  return listenerFromLookup(port, lookup);
}

/**
 * Was this pid inspectable as a flair worktree? `null` when cwd and
 * cmdline could not be read — do not treat that as "not flair".
 */
function inspectServingFlairPackage(pid: number): boolean | null {
  const cwd = defaultReadProcessCwd(pid);
  const cmdline = defaultReadProcessCmdline(pid);
  if (cwd === null && cmdline === null) return null;
  return resolveServingFlairPackage(pid) !== null;
}

export function gatherDaemonOwnerEvidence(dataDir: string): Omit<DaemonEvidence, "identity" | "health"> & { sidecar: SidecarRead } {
  const dataDirUnsafe = checkDataDirSafe(dataDir);
  const pidfile = readPidfile(dataDir);
  const sidecar = readSidecar(dataDir);
  const sidecarLiveness = sidecar.kind === "present" ? probePidLiveness(sidecar.pid) : null;
  const lastKnownPid = pidfile.kind === "absent" && sidecar.kind === "present" ? sidecar.pid : undefined;
  const pidLiveness = pidfile.kind === "present" ? probePidLiveness(pidfile.pid)
    : lastKnownPid !== undefined ? probePidLiveness(lastKnownPid)
    : pidfile.kind === "absent" && sidecar.kind === "unreadable" ? { kind: "unknown" as const, reason: sidecar.reason } : null;

  return { dataDirUnsafe, pidfile, lastKnownPid, pidLiveness, sidecar, sidecarLiveness };
}

/** Gather every piece of evidence the classifier needs, in one place. */
export async function gatherDaemonEvidence(port: number, dataDir: string): Promise<DaemonEvidence> {
  const owner = gatherDaemonOwnerEvidence(dataDir);
  const { dataDirUnsafe, pidfile, lastKnownPid, pidLiveness, sidecarLiveness } = owner;
  let sidecar = owner.sidecar;

  // flair#2055: a sidecar that names a pid which is CONFIRMED gone is STALE, not
  // a disagreement with hdb.pid. After `flair stop` ended a directly started
  // Harper, the sidecar it wrote still names the stopped pid; a later instance
  // under a different supervisor (a systemd unit's Harper) writes its own pid
  // to hdb.pid, and the old code read the mismatch as an identity conflict and
  // refused every stop/restart. Dropping the stale sidecar here (treating it as
  // absent) lets the self-heal below adopt the identity from the LIVE process
  // on the evidence that process serves — never from the dead pid's record.
  // Liveness that cannot be determined is NOT stale: the sidecar stays and the
  // refusal stands (unknown evidence never licenses an action).
  if (sidecar.kind === "present" && dataDirUnsafe === null) {
    if (classifySidecarStaleness(sidecar, sidecarLiveness!).kind === "stale") {
      sidecar = { kind: "absent" };
    }
  }

  // Probe health first so the self-heal gate below can use it without a
  // second round-trip. Also consumed at the end for the classifier.
  const health = await probeHealth(port);

  // flair#1454 self-heal: a daemon started by a pre-sidecar version of flair
  // (upgrade-across-#1454) has a live pid in hdb.pid but no flair-daemon.json.
  // Without this path, classifyDaemonState returns DISAGREEMENT and `flair stop`
  // refuses — breaking the upgrade flow for every existing user.
  //
  // SECURITY (flair#1478): /Health "ok" is flair-identified 2xx, not a bare
  // HTTP response. The ±2s start-time check is still circular here (we write
  // the sidecar from the live process's own start time). Identity is:
  //   1. res.ok + flair /Health body — a decoy 200 is `foreign`, not healed
  //   2. the port's listener pid is the launched pid (lsof, best-effort)
  //   3. that pid is the flair instance for this dataDir (worktree/ROOTPATH)
  // A stale or foreign pid holding the port is NOT healed. False-green is
  // worse than no self-heal.
  //
  // The write uses mode 0600 and atomic rename. We skip self-heal when the dataDir is unsafe
  // (symlink / world-writable) — the check has already happened above.
  let portOwner: PortOwnerResult = { kind: "unavailable" };
  let instanceMatch: InstanceMatch = { kind: "unavailable" };
  if (
    sidecar.kind === "absent" &&
    dataDirUnsafe === null &&
    pidfile.kind === "present" &&
    pidLiveness?.kind === "alive"
  ) {
    const pid = pidfile.pid;
    portOwner = classifyPortOwner({ launchedPid: pid, listenerPids: resolveListenerPids(port) });
    const { rootPath, environReadable } = readProcessRootPath(pid);
    instanceMatch = classifyInstanceMatch({
      expectedDataDir: canonicalizeExistingPath(dataDir),
      processRootPath: rootPath ? canonicalizeExistingPath(rootPath) : null,
      environReadable,
      servingFlairPackage: inspectServingFlairPackage(pid),
    });
    if (shouldAdoptMissingSidecar({
      sidecarAbsent: true,
      dataDirSafe: true,
      pidfilePresent: true,
      pidAlive: true,
      health,
      portOwner,
      instanceMatch,
    })) {
      const publication = writeDaemonSidecar(dataDir, pid, port);
      // Self-heal stays best-effort: a refusal falls through to DISAGREEMENT, which names its reason.
      sidecar = publication.published === false ? { kind: "unreadable", reason: publication.reason } : readSidecar(dataDir);
    }
  }

  const identity = verifyIdentity({
    pidfilePid: pidfile.kind === "present" ? pidfile.pid : null,
    sidecar,
    readStartTime: readProcessStartTimeMs,
  });
  return { ...owner, identity, health };
}

/**
 * CLI adapter over the shared publication primitive (flair#3370). Direct
 * starts, confirmed managed starts, init's spawned child, managed-start
 * recording and the adoption writer all publish through here.
 *
 * The adapter supplies the package version; the primitive reads the named
 * pid's kernel birth time itself and never accepts a caller-supplied
 * timestamp. A refusal is returned, not thrown, so a health error or an
 * existing local verdict is never masked.
 */
function writeDaemonSidecar(
  dataDir: string,
  pid: number,
  port: number,
  readStartTime: (pid: number) => number | null = readProcessStartTimeMs,
): DaemonSidecarPublication {
  return publishDaemonSidecar(dataDir, pid, port, { flairVersion: __pkgVersion, readStartTime });
}

/**
 * Best-effort removal of a sidecar naming a PID the probe observed gone.
 * A matching confirmedGonePid skips another liveness probe; null probes it.
 * A fresh O_NOFOLLOW read must still name that PID. Non-ENOENT unlink errors are logged.
 */
export function removeStaleSidecarIfConfirmedDead(
  dataDir: string,
  confirmedGonePid: number | null = null,
  probe: (pid: number) => PidLiveness = probePidLiveness,
): void {
  const observed = readSidecar(dataDir);
  if (observed.kind !== "present") return;
  const observedPid = observed.pid;
  const observedPidLiveness: PidLiveness =
    confirmedGonePid !== null && confirmedGonePid === observedPid ? { kind: "gone" } : probe(observedPid);
  // A re-read naming a different PID is left alone.
  const fresh = readSidecar(dataDir);
  if (!shouldRemoveSidecarAfterStop({ observedPid, observedPidLiveness, sidecar: fresh })) return;
  const sidecarPath = join(dataDir, "flair-daemon.json");
  try {
    unlinkSync(sidecarPath);
  } catch (err: any) {
    if (err?.code === "ENOENT") return; // raced with another remover
    console.error(`could not remove the stale daemon sidecar ${sidecarPath}: ${err?.code ?? err?.message}`);
  }
}

/**
 * Refuse to act on a launchd service that belongs to a DIFFERENT data
 * directory than the one the command is operating on (flair#902).
 *
 * `resolveLaunchdLabel`'s instance-scoped label is a hash of the data dir,
 * so it can never address another instance — but its pre-flair#693 legacy
 * fallback CAN: `ai.tpsdev.flair` is a single global label, returned for
 * ANY data dir whenever that plist exists. On a host that still has one,
 * `flair snapshot restore --data-dir <scratch>` would resolve the legacy
 * service and stop whatever install it actually belongs to.
 *
 * The plist records the instance it was written for (`ROOTPATH`), so the
 * check is exact. Refuses ONLY on positive contradiction: a plist with no
 * ROOTPATH (hand-written, or some other writer's) is no evidence and is
 * left alone rather than blocking a legitimate stop.
 *
 * Never logs plist contents — the plist embeds HDB_ADMIN_PASSWORD. Only the
 * extracted ROOTPATH path ever reaches a message.
 */

/**
 * Read the ROOTPATH declared in a launchd plist, or null if it cannot be
 * determined (file missing, unreadable, or no ROOTPATH key).
 *
 * The plist stores this XML-escaped (buildLaunchdPlist), so the returned
 * value is decoded through unescapeXml before being returned — a data dir
 * containing `&` is on disk as `&amp;` and this returns the literal `&`.
 *
 * Never logs plist contents — the plist embeds HDB_ADMIN_PASSWORD.
 */
export function readPlistRootPath(plistPath: string): string | null {
  try {
    const raw = readFileSync(plistPath, "utf-8");
    const m = raw.match(/<key>ROOTPATH<\/key>\s*<string>([^<]*)<\/string>/);
    return m ? unescapeXml(m[1]) : null;
  } catch {
    return null;
  }
}

export function assertLaunchdServiceOwnedBy(
  dataDir: string,
  label: string,
  plistPath: string,
  action: "stop" | "start",
): void {
  const declared = readPlistRootPath(plistPath);
  if (declared === null) return;
  if (resolve(declared) === resolve(dataDir)) return;

  throw new Error(
    `refusing to ${action} launchd service ${label}: its plist (${plistPath}) is registered to data directory ` +
      `${resolve(declared)}, not ${resolve(dataDir)} — that is a different Flair instance. ` +
      `Re-run with --data-dir ${resolve(declared)} to act on that one, or run ` +
      `'flair init --data-dir ${resolve(dataDir)}' to register a service for this one.`,
  );
}

// ─── flair service ────────────────────────────────────────────────────────────
// Command registration lives in src/commands/service.ts (flair#1636).
// Bind shared cli-locals first so the extracted module never imports this file.
bindServiceCli({
  afterFailedLaunchdAttempt,
  assessInstallTree,
  buildDirectSpawnEnv,
  closedDirectSpawnEnv,
  defaultDataDir,
  ensureLaunchdServiceLoaded,
  flairPackageDir,
  gatherDaemonEvidence,
  gatherDaemonOwnerEvidence,
  guardEngineNotBackwards,
  harperBinNotFoundMessage,
  harperSearchRoots,
  launchdLabel,
  observeLaunchdLoadability,
  observeLaunchdManagement,
  probeHealth,
  readyOpsSocketPosture,
  readLaunchdJobPid: (label: string) => readLaunchctlJobState(label, realLaunchctlLister).pid,
  recordManagedStartSidecar,
  resolveHarperBin,
  resolveHttpBindHost,
  resolveHttpPort,
  resolveLaunchdLabel,
  resolveOpsBindHost,
  resolveOpsPort,
  restartFlair,
  removeStaleSidecarIfConfirmedDead,
  stampEngineVersionIfRunning,
  verifyHttpListenerOwnershipAfterStart,
  waitForHealth,
  waitForProcessExit,
  writeDaemonSidecar,
  LEGACY_LAUNCHD_LABEL,
  STARTUP_TIMEOUT_MS,
});
registerService(program);

// ─── "is it still under launchd?" (flair#1022) ─────────────────────────────
//
// The pure logic lives in src/lib/launchd-management.ts; these two adapters
// are the only places that talk to real launchd or the real filesystem, so a
// test can exercise every branch above without either.

/** `launchctl list <label>`, capped so an unreachable launchd cannot hang the CLI. */
const realLaunchctlLister: LaunchctlLister = (label) => {
  const res = spawnSync("launchctl", ["list", label], {
    encoding: "utf-8",
    timeout: LAUNCHCTL_QUERY_TIMEOUT_MS,
  });
  return { code: res.status, stdout: res.stdout ?? "" };
};

/** The current uid. `getuid` is always present on macOS; 0 is a harmless fallback. */
function currentUid(): number {
  return typeof process.getuid === "function" ? process.getuid() : 0;
}

/**
 * `launchctl <verb> <target>` — READ-ONLY queries only (`print`,
 * `print-disabled`), capped so an unreachable launchd cannot hang the CLI.
 * These are the preflight runners (flair#2040).
 */
function launchctlQueryRunner(verb: "print" | "print-disabled", target: string): DomainProbeRunner {
  return () => {
    const res = spawnSync("launchctl", [verb, target], {
      encoding: "utf-8",
      timeout: DOMAIN_PROBE_TIMEOUT_MS,
    });
    if (res.error && res.status === null) throw res.error;
    return { code: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
  };
}

/**
 * Can this process load and start `label` in the GUI domain right now?
 * (flair#2040) — `launchctl print gui/<uid>` (is the domain reachable from this
 * session?) then `launchctl print-disabled gui/<uid>` (is the label disabled
 * there?). Both read-only.
 */
function observeLaunchdLoadability(label: string): LaunchdLoadability {
  const uid = currentUid();
  const domain = launchdGuiDomain(uid);
  return assessLaunchdLoadability({
    platform: process.platform,
    uid,
    label,
    printDomain: launchctlQueryRunner("print", domain),
    printDisabled: launchctlQueryRunner("print-disabled", domain),
  });
}

/** Ceiling on one bootstrap/bootout/kickstart. */
const LAUNCHCTL_MUTATION_TIMEOUT_MS = 30_000;

/** The real `launchctl …` command runner (execSync; throws on a non-zero exit). */
const realLaunchctlCommand: LaunchctlRunner = (cmd) => {
  execSync(cmd, { stdio: "pipe", timeout: LAUNCHCTL_MUTATION_TIMEOUT_MS });
};

/**
 * Unload `labels` from the GUI domain and VERIFY each is gone (flair#2040).
 * Used before a direct-start fallback so a job whose load half-worked cannot be
 * started by KeepAlive underneath the direct process. Returns null when every
 * label is PROVEN absent; otherwise which job could not be shown gone, and why
 * — and then the caller must NOT start directly (nor say the job was unloaded).
 */
function bootoutLaunchdJob(labels: string[]): { target: string; detail: string } | null {
  const domain = launchdGuiDomain(currentUid());
  for (const label of labels) {
    const notGone = ensureLaunchdJobAbsent({ run: realLaunchctlCommand, domain, label });
    if (notGone !== null) return { target: `${domain}/${label}`, detail: notGone };
  }
  return null;
}

/**
 * After the launchd attempt of `flair start`, or of the start leg of restart /
 * upgrade / snapshot, failed: may the caller start Flair directly? (flair#2040)
 * One decision for both start paths.
 *
 *   - A VALIDATION refusal (isLaunchdValidationRefusal: the plist failed a check
 *     made before any launchctl call that changes state) loaded and unloaded
 *     nothing, so nothing is booted out here either — a loaded legacy job is
 *     left exactly as it was, and so are both plists. The jobs are only READ:
 *     a direct start is allowed only when every one of `labels` is PROVEN
 *     absent. A loaded job, or one whose presence cannot be read, could be
 *     started by launchd underneath the direct process, so the caller must not
 *     start directly.
 *   - A failed LOAD may have left a job loaded: unload `labels` and VERIFY
 *     each is gone (bootoutLaunchdJob) before a direct start.
 *
 * `lines` are what the caller reports (stderr), whether or not it starts
 * directly. `directStart` false means: start nothing and fail.
 */
function afterFailedLaunchdAttempt(
  actor: string,
  jobLabel: string,
  labels: string[],
  err: any,
): { directStart: boolean; lines: string[] } {
  const cause = err?.message ?? String(err);
  if (isLaunchdValidationRefusal(err)) {
    const blocking = firstLaunchdJobNotProvenAbsent(realLaunchctlCommand, launchdGuiDomain(currentUid()), labels);
    if (blocking !== null) {
      return { directStart: false, lines: renderStartLaunchdValidationBlocked(actor, jobLabel, cause, blocking.target, blocking.presence) };
    }
    return { directStart: true, lines: [renderStartLaunchdValidationRefused(actor, jobLabel, cause)] };
  }
  const notGone = bootoutLaunchdJob(labels);
  if (notGone !== null) {
    return { directStart: false, lines: renderStartLaunchdUnloadUncertain(actor, notGone.target, cause, notGone.detail) };
  }
  return { directStart: true, lines: [renderStartLaunchdFailed(actor, jobLabel, cause)] };
}

/**
 * `plutil -lint` over plist CONTENT, before it is written anywhere launchd
 * reads (flair#2040). Returns a problem line, or null ONLY when plutil ran and
 * accepted it. A plutil that cannot be run, times out or dies on a signal is a
 * problem too: a lint that did not run is not a lint that passed. Creating,
 * writing or removing its temporary copy can THROW; migrateLegacyLaunchdLabel
 * and init's launchd step (lintReplacementPlist) turn any throw into a
 * validation refusal before they unload anything.
 */
function lintLaunchdPlistContent(content: string): string | null {
  if (process.platform !== "darwin") return null;
  const dir = mkdtempSync(join(tmpdir(), "flair-plist-lint-"));
  try {
    const file = join(dir, "candidate.plist");
    writeFileSync(file, content, { mode: 0o600 });
    const res = spawnSync("plutil", ["-lint", file], { encoding: "utf-8", timeout: DOMAIN_PROBE_TIMEOUT_MS });
    if (res.error || res.status === null) {
      const why = res.error ? res.error.message : `it ended on ${res.signal ?? "a signal"}`;
      return `plutil -lint could not check the plist (${why}), so its syntax is unverified`;
    }
    if (res.status === 0) return null;
    return `plutil -lint rejected the plist (${(res.stdout || res.stderr || "").trim().split("\n")[0].replace(file, "<plist>")})`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Everything `doctor --fix` / `init` must know about a plist before they stop,
 * unload or replace anything for it (flair#2040): its paths (launcher, node,
 * Harper, working directory, data directory) and, on macOS, its syntax.
 */
function validateLaunchdPlistContent(
  content: string,
  lint: (content: string) => string | null = lintLaunchdPlistContent,
): string | null {
  return checkLaunchdPlistBeforeLoad(content) ?? lint(content);
}

/**
 * Which process is actually serving `dataDir` — Harper's own `hdb.pid` first,
 * then the listener on `port`.
 *
 * `hdb.pid` is written by the Harper process itself on every boot regardless
 * of who spawned it, which is exactly the property this needs: it is the same
 * number on the launchd path and on the direct-spawn fallback, so comparing it
 * against launchd's reported PID is a real comparison rather than a proxy.
 * The port listener is the backstop for an install whose PID file is missing;
 * `null` (neither available) is handled by the caller as "no evidence", never
 * as "detached".
 */
function resolveInstanceServingPid(
  dataDir: string,
  port: number,
  deps: {
    readStartSecondMs?: (pid: number) => number | null;
    findListeningPids?: (port: number) => number[];
    readCmdline?: (pid: number) => string | null;
  } = {},
): number | null {
  let listeningPids: number[] = [];
  try {
    listeningPids = deps.findListeningPids?.(port)
      ?? listeningPidsOnPort(port, () => execFileSync("lsof", ["-ti", `:${port}`, "-sTCP:LISTEN"], { encoding: "utf-8", timeout: 2_000, killSignal: "SIGKILL" }));
  } catch { /* lsof unavailable — the PID file may still answer */ }
  // flair#2056: the `hdb.pid` pid is used as PID-file evidence only when it is
  // alive, its command line passes isHarperProcessCommandLine (node or bun
  // followed by a Harper entry path; see there for what a `ps` line cannot
  // establish), and no flair#1454 sidecar disagrees. A sidecar is not
  // required: an instance started by a pre-sidecar flair, or the one the
  // launchd launcher execs, has none. A sidecar disagrees when it names a
  // different pid, or a startTimeMs more than 2000 ms from the pid's start
  // second (readProcessStartSecondMs). When the pid is not used,
  // pickInstancePid returns the first process listening on `port`, if any,
  // which can be the same pid.
  const sidecar = readSidecar(dataDir);
  const isPidFileEvidence = (pid: number): boolean => {
    if (sidecar.kind === "present") {
      if (sidecar.pid !== pid) return false;
      const startSecondMs = (deps.readStartSecondMs ?? readProcessStartSecondMs)(pid);
      if (startSecondMs === null || !sidecarStartAgrees(startSecondMs, sidecar.startTimeMs)) return false;
    }
    const cmdline = (deps.readCmdline ?? defaultReadProcessCmdline)(pid);
    return cmdline !== null && isHarperProcessCommandLine(cmdline);
  };
  return pickInstancePid({
    pidFilePid: readHarperPid(dataDir),
    isAlive: isProcessAlive,
    listeningPids,
    isPidFileEvidence,
  });
}

// ─── which install tree serves this instance (flair#2034 §2) ────────────────
//
// The pure decision lives in src/lib/tree-divergence.ts (proof) and
// src/lib/service-repoint.ts (re-point planning). These adapters are the only
// places that read the real launchd / systemd / process state or write a unit.

/** realpath, or the lexically resolved path when it cannot be resolved. */
function canonicalOr(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function samePathCanonical(a: string, b: string): boolean {
  return canonicalOr(a) === canonicalOr(b);
}

function realRepointDeps(): RepointDeps {
  return {
    exists: existsSync,
    samePath: samePathCanonical,
    canonical: canonicalOr,
    treeVersion: (dir) => readFlairPackageAt(dir)?.version ?? null,
    homebrewOptAlias: (nodeBin) => homebrewOptAlias(nodeBin),
  };
}

/**
 * `systemctl show` for a unit — of this user's manager (`--user`) or the
 * system's: MainPID, the file it loaded (FragmentPath), every drop-in it
 * applies (DropInPaths) and its WorkingDirectory. null when it could not be
 * read. Read-only and bounded; never throws.
 */
function systemctlShow(unitName: string, manager: SystemdManager): string | null {
  const res = spawnSync(
    "systemctl",
    [
      ...(manager === "user" ? ["--user"] : []),
      "show", "-p", "MainPID", "-p", "FragmentPath", "-p", "DropInPaths", "-p", "WorkingDirectory", "--", unitName,
    ],
    { encoding: "utf-8", timeout: LAUNCHCTL_QUERY_TIMEOUT_MS },
  );
  return res.status === 0 ? String(res.stdout ?? "") : null;
}

function systemdUserUnitState(unitName: string): SystemdUnitManagerState | null {
  const out = systemctlShow(unitName, "user");
  return out === null ? null : systemdUnitStateFromShow(out);
}

/** The MainPID a manager reports for a unit (0: no main process), or null when it could not be asked. */
function systemdUnitMainPid(unitName: string, manager: SystemdManager): number | null {
  const out = systemctlShow(unitName, manager);
  return out === null ? null : mainPidFromShow(out);
}

/** /proc/<pid>/cgroup, read directly. */
function readProcCgroup(pid: number): string {
  return readFileSync(`/proc/${pid}/cgroup`, "utf-8");
}

/**
 * What this host knows about which process serves `dataDir` on `port`: the
 * data dir's PID file (only when that process is alive) and the distinct PIDs
 * listening on the port (null when they could not be read).
 */
function localPidEvidence(dataDir: string, port: number): LocalPidEvidence {
  let listeners: number[] | null;
  try {
    const out = execSync(`lsof -ti :${port} -sTCP:LISTEN`, { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
    listeners = [...new Set(parseListeningPids(out, process.pid))];
  } catch (err: any) {
    // lsof exits 1 with no output when nothing listens; anything else is "could not read".
    listeners = err?.status === 1 && String(err?.stdout ?? "").trim() === "" ? [] : null;
  }
  const pidFilePid = readHarperPid(dataDir);
  return { pidFile: pidFilePid !== null && isProcessAlive(pidFilePid) ? pidFilePid : null, listeners };
}

/** This CLI's own install tree (realpath) and version. */
function cliInstallTree(): { dir: string; version: string | null } {
  const loc = findFlairPackageDir(flairPackageDir());
  return { dir: loc?.dir ?? canonicalOr(flairPackageDir()), version: __pkgVersion || loc?.version || null };
}

export interface ServingTreeQuery {
  /** False when the queried instance is not this host's local instance for the data dir (--target, a remote URL). */
  local: boolean;
  queryUrl?: string;
  /** The PID the answering process reported about itself (/HealthDetail `pid`). */
  respondingPid?: number | null;
  /** The version the answering process reported (/Health `version`). */
  runningVersion?: string | null;
}

/** Which install tree serves `dataDir`'s instance — proven from the service manager, or unknown. */
function resolveServingTree(dataDir: string, port: number, query: ServingTreeQuery): ServingTree {
  const { label, plistPath } = resolveLaunchdLabel(dataDir);
  return proveServingTree({
    platform: process.platform,
    local: query.local,
    queryUrl: query.queryUrl ?? `http://127.0.0.1:${port}`,
    dataDir,
    respondingPid: query.respondingPid ?? null,
    localPids: () => localPidEvidence(dataDir, port),
    launchd: { label, plistPath },
    launchdJobPid: (l) => readLaunchctlJobState(l, realLaunchctlLister).pid,
    // Linux: the unit is found from the serving process's cgroup, then checked
    // against what systemd reports for it (MainPID, FragmentPath, drop-ins).
    ...linuxUnitProbe({
      readFile: (p) => readFileSync(p, "utf-8"),
      systemctlShow,
      uid: typeof process.getuid === "function" ? process.getuid() : -1,
      userUnitDir: userSystemdDir(),
    }),
    servingPackage: (pid) => resolveServingFlairPackage(pid),
    exists: existsSync,
    read: (p) => readFileSync(p, "utf-8"),
    samePath: samePathCanonical,
  });
}

/** This CLI's tree vs the tree proven to serve `dataDir`'s instance. */
function assessInstallTree(dataDir: string, port: number, query: ServingTreeQuery): TreeAssessment {
  return assessTreeDivergence({
    cli: cliInstallTree(),
    serving: resolveServingTree(dataDir, port, query),
    runningVersion: query.runningVersion ?? null,
    currentNodeBin: process.execPath,
    samePath: samePathCanonical,
  });
}

export type { MainServiceRepointResult };

/**
 * Re-point an adopted pass-file plist's runtime paths (see planPlistRuntimeRepoint):
 * planned from `planned` (a regular-file snapshot), written only over those
 * same bytes (see applyRepointPlan).
 */
function repointAdoptedPlistFile(
  planned: AtomicFileSnapshot,
  targets: RepointTargets,
  owner: PlistOwnership,
  opts: { dryRun?: boolean; atomic?: AtomicWriteHooks } = {},
): MainServiceRepointResult {
  const plan = planPlistRuntimeRepoint(planned.content, targets, realRepointDeps(), planned.path, owner);
  return applyRepointPlan(plan, planned, { dryRun: opts.dryRun, atomic: opts.atomic });
}

/**
 * Re-point THIS instance's own service unit at this CLI's install tree —
 * `flair init` (Linux) and `flair doctor --fix`. macOS: the data dir's own
 * pass-file plist (see PlistOwnership for what makes it this instance's).
 * Linux: the systemd USER unit proven to own the answering process — the file
 * systemd loaded for it, with no drop-ins. Only runtime paths change; see
 * src/lib/service-repoint.ts for the shapes and src/lib/service-repoint-apply.ts
 * for the write.
 */
function repointMainServiceUnit(
  dataDir: string,
  port: number,
  opts: { dryRun?: boolean } = {},
): MainServiceRepointResult {
  const dryRun = opts.dryRun === true;
  const cli = cliInstallTree();
  const harper = harperBin();
  if (!harper) return { kind: "refused", detail: harperBinNotFoundMessage(harperSearchRoots()) };
  const targets: RepointTargets = {
    launcher: launchdLauncherPath(cli.dir),
    nodeBin: preferVersionManagerAlias(process.execPath),
    harperBin: harper,
    workingDirectory: cli.dir,
    cliVersion: cli.version,
  };

  if (process.platform === "darwin") {
    const { label, plistPath } = resolveLaunchdLabel(dataDir);
    if (!existsSync(plistPath)) {
      return { kind: "not-applicable", detail: `no launchd service is registered for this data directory (${plistPath})` };
    }
    let planned: AtomicFileSnapshot;
    try {
      planned = snapshotRegularFile(plistPath);
    } catch (err: any) {
      return {
        kind: "refused",
        unitPath: plistPath,
        detail:
          `${plistPath} is not re-pointed: ${err?.message ?? err}; flair rewrites only a regular plist file in place. ` +
          `To move it, set its launcher, node, Harper entry and WorkingDirectory to this CLI's tree (${cli.dir}) by ` +
          "hand in the file it points to, then run: flair restart",
      };
    }
    const raw = planned.content;
    const disposition = classifyPlist(plistPath, dataDir, {
      exists: existsSync,
      read: () => raw,
      readRootPath: () => readPlistRootPath(plistPath),
    });
    if (disposition !== "ours") {
      return {
        kind: "refused",
        unitPath: plistPath,
        detail: `${plistPath} cannot be attributed to this data directory (${disposition}); run flair doctor --fix to repair launchd management first.`,
      };
    }
    if (plistCarriesInlineAdminPassword(raw)) {
      return {
        kind: "refused",
        unitPath: plistPath,
        detail: `${plistPath} still embeds the admin password inline; run flair doctor --fix first (it regenerates the plist in pass-file mode).`,
      };
    }
    return repointAdoptedPlistFile(
      planned,
      targets,
      { label, dataDir, home: resolveHome(), adminPassFile: defaultAdminPassPath() },
      { dryRun },
    );
  }

  if (process.platform === "linux") {
    const serving = resolveServingTree(dataDir, port, { local: true });
    if (serving.kind !== "proven") {
      return { kind: "not-applicable", detail: `no service unit is proven to serve this instance: ${serving.reason}` };
    }
    return repointSystemdUserUnit(
      serving,
      targets,
      {
        repoint: realRepointDeps(),
        exists: existsSync,
        unitState: systemdUserUnitState,
        reload: () => {
          execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "pipe", timeout: 30_000 });
        },
      },
      { dryRun },
    );
  }

  return { kind: "not-applicable", detail: `${process.platform} has no service manager flair re-points` };
}

/** Agent signing-key ids under `keysDir` — node-scoped federation keys excluded. */
function collectKeyAgentIds(keysDir: string): string[] {
  if (!existsSync(keysDir)) return [];
  try {
    const keyFiles = readdirSync(keysDir).filter((f) => f.endsWith(".key"));
    const { agentKeyIds } = partitionKeyIds(
      keyFiles.map((f) => f.replace(/\.key$/, "")),
      keysDir,
    );
    return agentKeyIds;
  } catch {
    return [];
  }
}

async function confirmYes(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const { createInterface } = await import("node:readline");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer: string = await new Promise((res) =>
    rl.question(question, (a) => { rl.close(); res(a); }),
  );
  return /^y(es)?$/i.test(answer.trim());
}

/**
 * flair#1439 — run the enumerable doctor catalog after upgrade's instance
 * probe, and offer a consented SessionStart-hook install when that check
 * fails. Silent writes are refused: `--install-hooks` or an interactive
 * yes is the only consent. The consent→write composition lives in
 * applyUpgradeHookConsent so tests can drive the path that actually
 * writes (or does not write) the hook file.
 *
 * Before the catalog run, `applyUpgradeMigrations` fires any version-keyed
 * migrations that are pending for the fromVersion→toVersion pair. These do
 * NOT require `--install-hooks` because the user already consented to the
 * affected integration when they ran `flair init` — the migration just
 * applies a new artifact that the old init could not have written.
 */
async function doctorRunAfterUpgrade(args: {
  management: LaunchdManagement;
  port: number;
  installHooksFlag: boolean;
  /** Previously installed version — null when unknown. */
  fromVersion: string | null;
  /** Newly installed (target) version — null when unknown. */
  toVersion: string | null;
}): Promise<DoctorRun> {
  const homeDir = resolveHome();
  const keysDir = defaultKeysDir();
  const detectedClientIds = detectClients().filter((c) => c.detected).map((c) => c.id);

  // ── Version-keyed upgrade migrations (flair#1439) ─────────────────────────
  // Apply any pending migrations BEFORE the doctor catalog run so that the
  // catalog sees the post-migration state (e.g. the hook is present, so the
  // session-start-hook check passes and the upgrade prints ✅ verified: healthy).
  const migCtx: UpgradeMigrationContext = {
    homeDir,
    port: args.port,
    detectedClientIds,
  };
  const migrations = applyUpgradeMigrations(args.fromVersion, args.toVersion, migCtx);
  for (const { results } of migrations.applied) {
    for (const r of results) {
      if (r.wrote) {
        console.log(`   ✓ ${r.message}`);
      } else if (!r.ok) {
        console.error(`   • ${r.message}`);
      }
      // Silently skip no-op (ok, !wrote) — nothing changed, nothing to say.
    }
  }
  if (!migrations.allOk) {
    // A migration reported a non-fatal issue (each is logged above). Say so
    // plainly rather than let the upcoming ✅ verified summary imply the upgrade
    // finished cleanly — the doctor catalog below reflects the real state.
    console.error(
      "   • one or more upgrade migrations did not complete cleanly — the doctor check below shows the current state.",
    );
  }

  const ctx = {
    homeDir,
    cwd: process.cwd(),
    detectedClientIds,
    launchd: args.management,
    keysDir,
    keyAgentIds: collectKeyAgentIds(keysDir),
  };
  const run = runDoctorChecks(ctx);
  const apply = (promptAccepted?: boolean) =>
    applyUpgradeHookConsent({
      homeDir,
      ctx,
      run,
      installHooksFlag: args.installHooksFlag,
      interactive: !!process.stdin.isTTY,
      promptAccepted,
      port: args.port,
    });

  let outcome = apply();
  if (outcome.consent === "prompt" && outcome.prompt) {
    console.log("");
    for (const line of outcome.prompt.preamble) console.log(`  ${line}`);
    outcome = apply(await confirmYes(outcome.prompt.question));
  }
  if (outcome.consent === "install") {
    for (const w of outcome.writes) {
      console.log(`   ${w.ok ? "✓" : "•"} ${w.message}`);
    }
  }
  if (outcome.consent === "skip-noninteractive") {
    for (const line of outcome.messages) {
      console.error(`   ${line}`);
    }
  }
  return outcome.run;
}

function printVerifiedSummary(summary: { degraded: boolean; lines: string[] }): void {
  for (const line of summary.lines) {
    if (summary.degraded) console.error(line); else console.log(line);
  }
}

/**
 * Observe whether `dataDir`'s instance is running under launchd right now.
 *
 * Called AFTER a restart completes, by both `flair restart` and `flair
 * upgrade` — see the module header for why this is an observation rather than
 * a flag carried out of `startFlairProcess` (the upgrade's restart may happen
 * in a child process, so no in-process flag survives).
 */
function observeLaunchdManagement(dataDir: string, port: number): LaunchdManagement {
  // Answered without touching the filesystem or lsof off darwin — this runs on
  // the success path of every restart and upgrade, including Linux's, where
  // there is no launchd to have fallen back from.
  if (process.platform !== "darwin") {
    return { state: "not-applicable", detail: `${process.platform} does not use launchd` };
  }
  const { label, plistPath } = resolveLaunchdLabel(dataDir);
  if (!existsSync(plistPath)) {
    return { state: "no-service", detail: `no launchd service is registered for this instance (${plistPath})` };
  }
  return assessLaunchdManagement({
    platform: process.platform,
    label,
    plistPath,
    instancePid: resolveInstanceServingPid(dataDir, port),
    plistExists: existsSync,
    list: realLaunchctlLister,
  });
}

/**
 * Record the identity sidecar for the instance a launchd-managed start brought
 * up during a CLI-managed start (flair#2411). The direct start path writes one
 * immediately after spawn. A launchd KeepAlive relaunch does not write one.
 *
 * The sidecar is written after launchd reports the same pid before and after a
 * Flair-shaped health response and matching serving-pid and hdb.pid reads.
 * The writer uses an atomic temp+rename and mode 0600; pidfile and sidecar
 * reads use O_NOFOLLOW.
 *
 * A throwing waitForHealth call rethrows its original error so the caller's
 * existing fallback still runs; a failed Flair fingerprint and the other
 * unconfirmed cases return `recorded: false`. Each unconfirmed return also
 * names what the confirmation probe saw in `confirmation`, so the caller's
 * warning can report it (flair#2422).
 */
export async function recordManagedStartSidecar(
  dataDir: string,
  port: number,
  label: string,
  deps: {
    adminUser?: string;
    adminPass?: string;
    timeoutMs?: number;
    list?: LaunchctlLister;
    waitForHealth?: (port: number, adminUser: string, adminPass: string, timeoutMs: number) => Promise<void>;
    probeHealth?: (port: number) => Promise<HealthResult>;
    servingPid?: (dataDir: string, port: number) => number | null;
    readStartTime?: (pid: number) => number | null;
    write?: (dataDir: string, pid: number, port: number, readStartTime?: (pid: number) => number | null) => DaemonSidecarPublication;
    warn?: (line: string) => void;
  } = {},
): Promise<{ recorded: true; pid: number; detail: string } | { recorded: false; confirmation: ManagedStartConfirmation; detail: string; reason?: string }> {
  const warn = deps.warn ?? ((line: string) => console.error(line));
  const timeoutMs = deps.timeoutMs ?? STARTUP_TIMEOUT_MS;
  try {
    await (deps.waitForHealth ?? waitForHealth)(
      port,
      deps.adminUser ?? DEFAULT_ADMIN_USER,
      deps.adminPass ?? process.env.HDB_ADMIN_PASSWORD ?? "",
      timeoutMs,
    );
  } catch (err: any) {
    warn(`⚠️  the instance for launchd job ${label} did not answer health within ${timeoutMs}ms, so its identity sidecar was not written (${err?.message ?? err})`);
    throw err;
  }
  // flair#2422: read launchd's job state, then probe health BEFORE branching on
  // that read. The probe is the confirmation's second look at the port, and its
  // result is what an unconfirmed start's warning reports.
  const job = readLaunchctlJobState(label, deps.list ?? realLaunchctlLister);
  const health = await (deps.probeHealth ?? probeHealth)(port);
  if (health.kind !== "ok") {
    const detail = `the instance for launchd job ${label} did not return Flair health (${health.kind}), so its identity sidecar was not written`;
    warn(`⚠️  ${detail}`);
    return { recorded: false, confirmation: health.kind, detail };
  }
  if (!job.registered) {
    const detail = `could not read launchd job ${label}, so its identity sidecar was not written`;
    warn(`⚠️  ${detail}`);
    return { recorded: false, confirmation: "flair", detail };
  }
  if (job.pid === null) {
    const detail = `launchd did not report a running pid for job ${label}, so its identity sidecar was not written`;
    warn(`⚠️  ${detail}`);
    return { recorded: false, confirmation: "flair", detail };
  }
  const serving = (deps.servingPid ?? ((_dataDir, httpPort) => {
    const listeners = resolveListenerPids(httpPort);
    return listeners?.length === 1 ? listeners[0] : null;
  }))(dataDir, port);
  if (serving === null) {
    const detail = `launchd job ${label} runs as process ${job.pid}, but the process serving this instance could not be identified, so its identity sidecar was not written`;
    warn(`⚠️  ${detail}`);
    return { recorded: false, confirmation: "flair", detail };
  }
  if (serving !== job.pid) {
    const detail = `the process answering on port ${port} is ${serving}, not launchd's process ${job.pid} for job ${label}, so its identity sidecar was not written`;
    warn(`⚠️  ${detail}`);
    return { recorded: false, confirmation: "flair", detail };
  }
  const again = readLaunchctlJobState(label, deps.list ?? realLaunchctlLister);
  if (!again.registered) {
    const detail = `could not re-read launchd job ${label}, so its identity sidecar was not written`;
    warn(`⚠️  ${detail}`);
    return { recorded: false, confirmation: "flair", detail };
  }
  if (again.pid !== job.pid) {
    const detail = `launchd job ${label} changed pid during health confirmation, so its identity sidecar was not written`;
    warn(`⚠️  ${detail}`);
    return { recorded: false, confirmation: "flair", detail };
  }
  const pidfile = readPidfile(dataDir);
  if (pidfile.kind !== "present" || pidfile.pid !== job.pid) {
    const detail = `hdb.pid does not confirm launchd job ${label}'s process ${job.pid}, so its identity sidecar was not written`;
    warn(`⚠️  ${detail}`);
    return { recorded: false, confirmation: "flair", detail };
  }
  const startTimeMs = (deps.readStartTime ?? readProcessStartTimeMs)(job.pid);
  if (startTimeMs === null) {
    const detail = `could not read the start time of launchd job ${label}'s process ${job.pid}, so its identity sidecar was not written`;
    warn(`⚠️  ${detail}`);
    return { recorded: false, confirmation: "flair", detail };
  }
  const publication = (deps.write ?? writeDaemonSidecar)(dataDir, job.pid, port, deps.readStartTime);
  if (publication.published === false) {
    const detail = `the identity sidecar for launchd job ${label}'s process ${job.pid} was not published (${publication.reason})`;
    warn(`⚠️  ${detail}`);
    return { recorded: false, confirmation: "flair", detail, reason: publication.reason };
  }
  return { recorded: true, pid: job.pid, detail: `launchd job ${label} is running as process ${job.pid}` };
}

// `preserveHttpPortValue` / `preserveSecurePort` / `bindHostOf` live in
// src/lib/http-bind.ts so the CLI's plist writer and the pure repair PLANNER
// (src/lib/launchd-repair.ts) share the exact same preservation rules, and the
// planner can refuse an unsupported configuration BEFORE the executor stops
// anything. Re-exported here for existing importers of this module.
export { preserveHttpPortValue, preserveSecurePort };

/**
 * Build the launchd plist for a `doctor --fix` repair (flair#1573 slice b).
 *
 * Deliberately DIVERGES from the `flair init` plist in one way that matters:
 * it always uses the pass-file (secret-free) mode, so the regenerated plist
 * never embeds HDB_ADMIN_PASSWORD inline — the exact regression this issue
 * exists to prevent. The ports and ROOTPATH come from the instance's own
 * harper-config.yaml (config authority, flair#914), never ~/.flair/config.yaml
 * or defaults, so the repair cannot re-bootstrap Harper against a different
 * directory or port.
 *
 * REPAIR IS AN EXPLICIT EXCEPTION TO "every bind goes through the
 * constructor". Credential repair promises not to move the instance's
 * coordinates (see the repair contract above this function), so it PRESERVES
 * the existing bind — host and port, in whatever form the instance recorded
 * them — rather than qualifying, narrowing or widening it. A bare legacy port
 * stays bare; an already-qualified `host:port` keeps its host; a wildcard TLS
 * listener with no intent marker is preserved as-is (changing it is migration's
 * job, not repair's). An unsupported (unparseable) or disabled value is
 * REFUSED rather than defaulted: substituting DEFAULT_PORT is itself a
 * coordinate change and would enable a plaintext listener on a TLS-only
 * instance.
 *
 * `config` is the parsed harper-config.yaml, already gated readable by the
 * caller. Throws when the Harper binary cannot be resolved — a plist pointing
 * at a missing binary is the stale-plist failure this repair must not write.
 */
export function buildRepairPlist(dataDir: string, config: Record<string, any>): string {
  const httpRaw = config?.http?.port;
  // Preserved verbatim (bare stays bare, qualified keeps its host). Throws for a
  // disabled or unparseable value — refuse rather than replace the plist.
  const httpBindValue = preserveHttpPortValue(httpRaw);
  const httpPort = harperPortValue(httpRaw)!;
  const opsPortRaw = config?.operationsApi?.network?.port;
  const opsPort = harperPortValue(opsPortRaw) ?? (httpPort - 1);
  const opsBind = detectOpsApiAllInterfacesBind(opsPortRaw);
  const opsBindHost = opsBind.boundHost ?? "127.0.0.1";
  const opsSocket = join(dataDir, "operations-server");
  // Preserve the config's exact ops-port form (host-qualified or bare) so the
  // regenerated plist neither re-narrows nor re-widens the bind — the
  // no-re-bootstrap guarantee is mechanical, not best-effort.
  const opsNetworkPort = typeof opsPortRaw === "string" && opsPortRaw.trim() !== ""
    ? opsPortRaw.trim()
    : opsNetworkPortValue(opsBindHost, opsPort);
  // TLS is preserved, never defaulted in and never enabled. The secure host
  // follows a "both or neither" rule with the plaintext bind: a secure value
  // that already names a host is preserved verbatim; a BARE secure value with a
  // BARE plaintext port is preserved bare too (repair moves neither — narrowing
  // TLS while plaintext stays wide would move a coordinate and drop LAN TLS
  // clients); and a bare secure value with a qualified plaintext bind is
  // qualified the same way as the plaintext host. A DISABLED secure listener
  // stays disabled (the key is not emitted).
  const httpSecureBind = qualifySecureBindValue(config?.http?.securePort, httpBindValue);
  const opsSecureBind = qualifySecureBindValue(config?.operationsApi?.network?.securePort, opsNetworkPort);
  const setConfig = JSON.stringify({
    rootPath: dataDir,
    http: {
      port: httpBindValue,
      cors: true,
      corsAccessList: httpCorsAccessList(httpPort),
      ...(httpSecureBind === undefined ? {} : { securePort: httpSecureBind }),
    },
    operationsApi: {
      network: {
        port: opsNetworkPort,
        cors: true,
        domainSocket: opsSocket,
        ...(opsSecureBind === undefined ? {} : { securePort: opsSecureBind }),
      },
    },
    ...MANAGED_HARPER_CONFIG,
    authentication: { authorizeLocal: false, enableSessions: true },
  });
  const harperBinPath = harperBin();
  if (!harperBinPath) throw new Error(harperBinNotFoundMessage(harperSearchRoots()));
  const label = launchdLabel(dataDir);
  const modelsDir = process.env.FLAIR_MODELS_DIR ?? join(dataDir, "models");
  return buildLaunchdPlist({
    label,
    execPath: process.execPath,
    harperBinPath,
    workingDirectory: flairPackageDir(),
    dataDir,
    modelsDir,
    setConfig,
    adminUser: DEFAULT_ADMIN_USER,
    httpPort: httpBindValue,
    opsNetworkPort,
    passFile: {
      launcher: launchdLauncherPath(),
      adminPassFile: defaultAdminPassPath(),
      home: resolveHome(),
      path: process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin",
    },
  });
}

/**
 * Resolve whether the pass-file launcher's argv is satisfiable (flair#1685),
 * WITHOUT touching the network or writing anything. Pure filesystem + env:
 *
 *   - an existing valid 0600 non-empty file  -> reuse, never rewrite
 *   - FLAIR_ADMIN_PASS / HDB_ADMIN_PASSWORD  -> a candidate the executor must
 *     prove against the live instance before it may write it
 *   - neither                                -> missing (refuse)
 *
 * An existing file that does not pass readSecretFileSecure (wrong mode, empty)
 * is reported missing rather than reused: the launcher re-checks the mode at
 * start time and would refuse the same file, so writing the plist around it
 * would reproduce #1685 one level down.
 */
function resolveAdminPassAvailability(path: string): AdminPassAvailability {
  if (existsSync(path)) {
    try {
      readAdminPassFileSecure(path);
      return { kind: "existing-valid" };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        kind: "missing",
        detail: `the admin-pass file at ${path} is unusable (${msg})`,
      };
    }
  }
  if (envAdminPass()) {
    return { kind: "candidate", source: "env" };
  }
  return {
    kind: "missing",
    detail:
      `the admin-pass file at ${path} does not exist and no credential is available in the environment. ` +
      `Run 'flair init' to provision ${path}, or start the instance and re-run 'flair doctor --fix'.`,
  };
}

/**
 * Check `adminPass` against the instance on loopback `port`: null when it
 * authenticates, else why not. `opsUrl` is the instance's ops endpoint for the
 * credential guard; omitted, `credentialOpsUrl` derives it. A guard refusal
 * (flair#3232) is thrown as `InstanceGuardRefusal`, not returned: nothing was
 * sent, so it says nothing about the credential.
 */
export type AdminPassProofResult = { kind: "rejected" | "unverified"; detail: string };

export async function proveAdminPassAgainstInstanceResult(
  port: number,
  adminPass: string,
  opsUrl?: string,
): Promise<AdminPassProofResult | null> {
  try {
    await api("GET", "/FederationPeers", undefined, {
      baseUrl: `http://127.0.0.1:${port}`,
      ...(opsUrl !== undefined ? { opsUrl } : {}),
      explicitAdminPass: adminPass,
      adminUser: DEFAULT_ADMIN_USER,
    });
    return null;
  } catch (err) {
    if (err instanceof InstanceGuardRefusal) throw err;
    if (err instanceof Error && err.cause instanceof ApiHttpError) err = err.cause;
    if (err instanceof ApiHttpError && (err.status === 401 || err.status === 403)) {
      return {
        kind: "rejected",
        detail: `the supplied admin credential was rejected (HTTP ${err.status})`,
      };
    }
    // Each ApiHttpError sendJsonRequest raises for this request begins its
    // message with `HTTP <status>`.
    const detail = err instanceof Error ? err.message : String(err);
    return {
      kind: "unverified",
      detail: `admin credential verification could not be completed (${detail})`,
    };
  }
}

export async function proveAdminPassAgainstInstance(
  port: number,
  adminPass: string,
  opsUrl?: string,
): Promise<string | null> {
  const result = await proveAdminPassAgainstInstanceResult(port, adminPass, opsUrl);
  return result?.detail ?? null;
}

/**
 * Validate the pass file against the launcher's OWN read contract before the
 * plist that names it is written (flair#1685): exists, readable, owner-only
 * (no group/other bits), non-empty. This is exactly the four checks
 * templates/launchd/start-flair-with-admin-pass.sh runs at start time; the
 * write side applies them so a plist is never written around a file the
 * launcher would refuse. Returns the problem, or null when the file is safe.
 */
function validateAdminPassFileForLauncher(path: string): string | null {
  try {
    readAdminPassFileSecure(path);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** Options for `writeInitLaunchdPlist` — the launchd-plist step of `flair init`. */
export interface WriteInitLaunchdPlistOptions {
  dataDir: string;
  /** The label-scoped plist path resolved by the caller (launchdPlistPath). */
  plistPath: string;
  label: string;
  /** The credential `flair init` resolved in-hand (generated, --admin-pass, --admin-pass-file, or env). May be "". */
  adminPass: string;
  adminUser: string;
  modelsDir: string;
  execPath: string;
  harperBinPath: string;
  workingDirectory: string;
  httpPort: number | string;
  opsNetworkPort: string;
  setConfig: string;
  /** The HTTP port to prove an in-hand credential against the running instance. */
  port: number;
  /** Override of `defaultAdminPassPath()`; tests point this at a temp dir. */
  adminPassPath?: string;
  /**
   * Whether a live instance is available to prove the credential against.
   * Defaults to true; tests that do not prove pass false (or inject `prove`).
   */
  liveInstance?: boolean;
}

/** Dependencies `writeInitLaunchdPlist` accepts so tests need no real network. */
export interface WriteInitLaunchdPlistDeps {
  /**
   * Prove a credential against the live instance; returns an error string, or
   * null when proven. `opsUrl` is the instance's ops endpoint for the
   * credential guard, whose refusal is thrown (flair#3232).
   */
  prove?: (port: number, credential: string, opsUrl?: string) => Promise<string | null>;
  /** Filesystem hooks for the adopted-plist re-point's read, re-check and write (tests). */
  atomic?: AtomicWriteHooks;
}

/**
 * The outcome of init's launchd-plist step.
 *
 * `unchanged`, `not-repointed` and `refused` all mean NO plist write happened:
 * `unchanged` when the instance is already adopted with the pass-file shape
 * and the re-point plan (src/lib/service-repoint.ts) has nothing to replace
 * (flair#1693 — init must not downgrade it, and re-writing would only churn the file);
 * `not-repointed` when an adopted plist serves another tree but may not be
 * moved (flair#2034 — the detail names the file, what did not match and the
 * hand edit: a separately managed tree, a possible downgrade, a plist not
 * provably this instance's or not in the shape flair writes, a symlink, or a
 * file that changed while it was being planned); `refused` when the launcher's
 * argv cannot be satisfied (flair#1685). `repointed` means ONLY the adopted
 * plist's runtime paths were replaced, atomically, over the bytes they were
 * planned from.
 */
export type WriteInitLaunchdPlistResult =
  | { kind: "written"; plistPath: string }
  | { kind: "unchanged"; plistPath: string; detail: string; pinnedNode?: string }
  | { kind: "repointed"; plistPath: string; detail: string }
  | { kind: "not-repointed"; plistPath: string; detail: string }
  | { kind: "refused"; detail: string };

/**
 * Write the launchd plist for `flair init`, with the SAME credential discipline
 * as the `doctor --fix` arms (flair#1693, closing flair#1685's other half).
 *
 * The old `flair init` wrote an INLINE plist (ProgramArguments = [node,
 * harper.js, run, .] + HDB_ADMIN_PASSWORD in EnvironmentVariables) unconditionally,
 * which downgraded an instance already adopted into the flair#1573 pass-file
 * shape and put the admin password into a config file. This function removes
 * that path structurally (there is no inline branch left to call — `passFile`
 * is required on `LaunchdPlistOptions`) and makes the writer own its
 * precondition:
 *
 *   1. An on-disk plist that is provably ours IN THE PASS-FILE SHAPE is never
 *      regenerated. An adopted instance is never downgraded, and a re-run of
 *      init does not churn mtime / flap launchd state. Its runtime paths alone
 *      are re-pointed in the cases src/lib/service-repoint.ts lists (flair#2034);
 *      otherwise it is left byte-for-byte unchanged.
 *   2. A plist that is provably another instance's (`foreign`) or cannot be
 *      attributed (`unattributable`) is refused, naming `flair doctor --fix`.
 *   3. Otherwise, resolve the pass file BEFORE writing anything: reuse an
 *      existing valid 0600 file; else prove the credential in hand against the
 *      running instance and write it 0600 atomically; else refuse with the
 *      file and the command named and write NO plist. Never a plist whose
 *      launcher argv cannot be satisfied.
 *
 */
/**
 * The loopback ops endpoint for a Harper `operationsApi.network.port` value
 * ("host:port" or a bare port; see opsNetworkPortValue): the bind host when it
 * is a loopback address, else 127.0.0.1. Undefined when it names no port.
 */
export function loopbackOpsUrl(opsNetworkPort: string | undefined): string | undefined {
  if (!opsNetworkPort) return undefined;
  const colon = opsNetworkPort.lastIndexOf(":");
  const host = colon === -1 ? "" : opsNetworkPort.slice(0, colon);
  const port = Number(colon === -1 ? opsNetworkPort : opsNetworkPort.slice(colon + 1));
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `http://${isLoopbackHostname(urlHost) ? urlHost : "127.0.0.1"}:${port}`;
}

/**
 * The ops endpoint a launchd credential check proves with, from the ops bind
 * the instance records (flair#3232): `{ opsUrl: undefined }` when none is
 * recorded (undefined or null), and the check derives one; the loopback URL
 * when the recorded value is a port or host:port; otherwise a refusal, never
 * another port source.
 */
export function recordedOpsBindUrl(bind: unknown): { opsUrl: string | undefined } | { malformed: true } {
  if (bind === undefined || bind === null) return { opsUrl: undefined };
  const text = typeof bind === "number" ? String(bind) : typeof bind === "string" ? bind.trim() : "";
  const opsUrl = loopbackOpsUrl(text);
  return opsUrl === undefined ? { malformed: true } : { opsUrl };
}

export async function writeInitLaunchdPlist(
  opts: WriteInitLaunchdPlistOptions,
  deps: WriteInitLaunchdPlistDeps = {},
): Promise<WriteInitLaunchdPlistResult> {
  const prove = deps.prove ?? proveAdminPassAgainstInstance;
  const adminPassPath = opts.adminPassPath ?? defaultAdminPassPath();

  // Already adopted: ours, pass-file shape -> leave the bytes alone (#1693).
  if (existsSync(opts.plistPath)) {
    let raw: string | null = null;
    try { raw = readFileSync(opts.plistPath, "utf-8"); } catch { raw = null; }
    if (raw !== null) {
      const disposition = classifyPlist(opts.plistPath, opts.dataDir, {
        exists: existsSync,
        read: () => raw,
        readRootPath: () => readPlistRootPath(opts.plistPath),
      });
      if (disposition === "foreign" || disposition === "unattributable") {
        return {
          kind: "refused",
          detail:
            `refusing to write the launchd plist at ${opts.plistPath}: ` +
            (disposition === "foreign"
              ? "it is registered to a different data directory, so it belongs to a different Flair instance."
              : "it has no ROOTPATH, so it cannot be proven to belong to this instance.") +
            " Run 'flair doctor --fix' to repair launchd management.",
        };
      }
      const refs = readPlistProgramRefs(opts.plistPath, () => raw as string);
      const launcherArg = refs?.programArguments[0] ?? "";
      const passFileShape =
        !plistCarriesInlineAdminPassword(raw) &&
        basename(launcherArg) === basename(launchdLauncherPath());
      if (disposition === "ours" && passFileShape) {
        // flair#2034 §2: never regenerated or downgraded (#1693), but its
        // RUNTIME paths — launcher, node, Harper entry, working directory —
        // are re-pointed at this CLI's tree when it serves another
        // npm-global tree AND it is provably this instance's plist in the
        // shape flair writes (service-repoint.ts). Every other byte stays. No
        // credential is needed: the pass-file path it names is left as it is.
        // The plan is made from a regular-file snapshot and written only over
        // those same bytes.
        let planned: AtomicFileSnapshot;
        try {
          planned = snapshotRegularFile(opts.plistPath, { lstat: deps.atomic?.lstat, readBytes: deps.atomic?.readBytes });
        } catch (err: any) {
          return {
            kind: "not-repointed",
            plistPath: opts.plistPath,
            detail:
              `${opts.plistPath} is not re-pointed: ${err?.message ?? err}; flair rewrites only a regular plist file in ` +
              "place. To move it, set its launcher, node, Harper entry and WorkingDirectory to this CLI's tree " +
              `(${opts.workingDirectory}) by hand in the file it points to, then run: flair restart`,
          };
        }
        if (planned.content !== raw) {
          return {
            kind: "not-repointed",
            plistPath: opts.plistPath,
            detail: `${opts.plistPath} changed while flair init was reading it; nothing was written. Re-run flair init.`,
          };
        }
        const r = repointAdoptedPlistFile(
          planned,
          {
            launcher: launchdLauncherPath(opts.workingDirectory),
            nodeBin: opts.execPath,
            harperBin: opts.harperBinPath,
            workingDirectory: opts.workingDirectory,
            cliVersion: readFlairPackageAt(opts.workingDirectory)?.version ?? null,
          },
          { label: opts.label, dataDir: opts.dataDir, home: resolveHome(), adminPassFile: adminPassPath },
          { atomic: deps.atomic },
        );
        switch (r.kind) {
          case "repointed":
            return { kind: "repointed", plistPath: opts.plistPath, detail: r.detail };
          case "refused":
            return { kind: "not-repointed", plistPath: opts.plistPath, detail: r.detail };
          default:
            return {
              kind: "unchanged",
              plistPath: opts.plistPath,
              detail:
                `the launchd service is already adopted with the pass-file launcher; leaving ${opts.plistPath} unchanged` +
                (r.kind === "pinned-node" ? ` (${r.detail})` : ""),
              ...(r.kind === "pinned-node" ? { pinnedNode: r.detail } : {}),
            };
        }
      }
    }
  }

  // Credential before plist (flair#1685): reuse an existing valid 0600 file,
  // else prove the in-hand credential against the live instance and write it
  // 0600, else refuse with no plist.
  if (resolveAdminPassAvailability(adminPassPath).kind !== "existing-valid") {
    const candidate =
      opts.adminPass || envAdminPass();
    if (!candidate) {
      return {
        kind: "refused",
        detail:
          `refusing to write the launchd plist: the admin-pass file at ${adminPassPath} does not exist and no ` +
          "admin credential is available to provision it. Set FLAIR_ADMIN_PASS or pass --admin-pass-file <path>, " +
          "then re-run 'flair init'.",
      };
    }
    if (opts.liveInstance !== false) {
      const recorded = recordedOpsBindUrl(opts.opsNetworkPort);
      if ("malformed" in recorded) {
        return {
          kind: "refused",
          detail:
            "refusing to write the launchd plist: its ops bind (OPERATIONSAPI_NETWORK_PORT) is not a port or host:port, " +
            "so the credential check cannot name the instance's ops endpoint. Re-run 'flair init' with --ops-port <port>. " +
            `No pass file was written to ${adminPassPath}.`,
        };
      }
      let proofResult: AdminPassProofResult | null = null;
      try {
        if (deps.prove) {
          const detail = await prove(opts.port, candidate, recorded.opsUrl);
          if (detail) {
            proofResult = {
              kind: detail.startsWith("admin credential verification could not be completed") ? "unverified" : "rejected",
              detail,
            };
          }
        } else {
          proofResult = await proveAdminPassAgainstInstanceResult(opts.port, candidate, recorded.opsUrl);
        }
      } catch (err) {
        if (!(err instanceof InstanceGuardRefusal)) throw err;
        return {
          kind: "refused",
          detail: `refusing to write the launchd plist: ${err.message} No pass file was written to ${adminPassPath}.`,
        };
      }
      if (proofResult) {
        const detail = proofResult.kind === "unverified"
          ? `refusing to write the launchd plist: could not verify the admin credential against the running instance (${proofResult.detail}).`
          : "refusing to write the launchd plist: the admin credential does not authenticate against the running " +
            `instance (${proofResult.detail}), so writing it to ${adminPassPath} would create a pass file the instance rejects. ` +
            "Run 'flair init' with the instance's current credential.";
        return {
          kind: "refused",
          detail,
        };
      }
    }
    writeAdminPassFile(adminPassPath, candidate);
  }

  const passFileProblem = validateAdminPassFileForLauncher(adminPassPath);
  if (passFileProblem) {
    return { kind: "refused", detail: `refusing to write the launchd plist: ${passFileProblem}` };
  }

  const plist = buildLaunchdPlist({
    label: opts.label,
    execPath: opts.execPath,
    harperBinPath: opts.harperBinPath,
    workingDirectory: opts.workingDirectory,
    dataDir: opts.dataDir,
    modelsDir: opts.modelsDir,
    setConfig: opts.setConfig,
    adminUser: opts.adminUser,
    httpPort: opts.httpPort,
    opsNetworkPort: opts.opsNetworkPort,
    passFile: {
      launcher: launchdLauncherPath(),
      adminPassFile: adminPassPath,
      home: resolveHome(),
      path: process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin",
    },
  });
  // No secret is embedded (pass-file mode), so 0644 matches the doctor arm.
  writeFileAtomic(opts.plistPath, plist, 0o644);
  return { kind: "written", plistPath: opts.plistPath };
}

/** One line `flair init` prints for its launchd step. */
export interface InitLaunchdLine {
  stream: "out" | "err";
  text: string;
}

/**
 * The outcome of `flair init`'s launchd step (flair#2040):
 *   - managed:  launchd runs this instance's job, verified (pid = serving pid);
 *   - direct:   the plist is on disk and Flair runs directly, NOT under launchd;
 *   - skipped:  preflight and validation refusals occur before unloading. It can
 *               also mean the original process still serves after bootout;
 *   - restored: replacing a serving legacy job failed after it was unloaded;
 *               the prior service was brought back (details in the lines);
 *   - unverified: launchd runs the job but the serving process could not be
 *               identified — no claim either way;
 *   - refused:  the plist writer refused (credential/ownership) — init exits 1;
 *   - down:     replacing failed AND every restore failed — init exits 1;
 *   - uncertain: a job could not be shown unloaded — during the restore (so
 *               nothing further was started), or when retiring an idle legacy
 *               job (its plist is kept and plist rollback attempted) — or
 *               validation failed and plist rollback failed (flair#2078,
 *               flair#2085); the state is reported as unknown — init exits 1.
 */
export type InitLaunchdOutcome = {
  kind: "managed" | "direct" | "unverified" | "skipped" | "restored" | "refused" | "down" | "uncertain";
  lines: InitLaunchdLine[];
};

/**
 * The exit code `flair init` uses for its launchd step's outcome (flair#2040):
 * 1 for the refused, down and uncertain failure outcomes; 0 otherwise.
 * A refusal may leave an existing launchd registration serving normally.
 */
function initLaunchdExitCode(kind: string): number {
  return kind === "refused" || kind === "down" || kind === "uncertain" ? 1 : 0;
}

/**
 * Restore the plist path to `prior` (flair#2040, flair#2078): its prior bytes,
 * or absent when there was none. Never throws:
 * `ok` false means the put-back FAILED, and `text` says so with the error.
 */
function putInitPlistBack(path: string, prior: FileSnapshot): { ok: boolean; text: string } {
  try {
    restoreFile(path, prior);
  } catch (e: any) {
    return { ok: false, text: `putting ${path} back FAILED (${e?.message ?? e})` };
  }
  return {
    ok: true,
    text: prior.kind === "absent" ? `the new plist ${path} was removed again` : `the prior plist bytes and mode at ${path} were restored`,
  };
}

function validateInitPlistAfterWrite(write: WriteInitLaunchdPlistOptions): { why: string; fix: string } | null {
  const installing = `the plist init would install for ${write.label}`;
  let refusal: { why: string; fix: string } | null = null;
  try {
    const problem = validateLaunchdPlistContent(readFileSync(write.plistPath, "utf-8"), (content) =>
      lintReplacementPlist(content, launchdMigrationLintForTests ?? lintLaunchdPlistContent, (failure) =>
        `${installing} could not be validated (${failure})`),
    );
    if (problem !== null) {
      refusal = { why: `${installing} cannot be loaded (${problem})`, fix: "npm install -g @tpsdev-ai/flair && flair init" };
    }
  } catch (e: any) {
    refusal = isLaunchdValidationRefusal(e)
      ? { why: e.message, fix: `make sure the temporary directory (${tmpdir()}) exists and is writable, and re-run 'flair init'.` }
      : { why: `${installing} could not be validated (${e?.message ?? String(e)})`, fix: "resolve the error above, and re-run 'flair init'." };
  }
  return refusal;
}

/**
 * `flair init`'s launchd step (flair#2040): may write or repoint this
 * instance's plist, retire a pre-flair#693 legacy registration, and report ONLY
 * what was verified.
 *
 * init starts Flair DIRECTLY and, since 9e3bd9ad, deliberately does not bounce
 * a running instance into launchd — so the ordinary outcome is "plist on disk,
 * running directly", and that is what it says. A check mark is printed only
 * when launchd is verified to run this instance (assessLaunchdManagement:
 * launchd's pid is the serving pid).
 *
 * The one path that stops something is retiring a LEGACY job that is the
 * process serving this instance: booting it out stops Flair. That path follows
 * the same rule as `doctor --fix`: preflight first (domain reachable, job
 * enabled), prepare + validate the replacement plist while the instance is still
 * up, and only then boot the legacy job out, load the replacement with
 * targeted commands, and verify it.
 * If the preflight fails, NOTHING is unloaded, removed or written; if the
 * validation fails — a lint that throws included (flair#2078) — no job is
 * unloaded and plist rollback is attempted; failure returns `uncertain`. The
 * non-legacy path uses the same rule (flair#2085).
 */
async function registerInitLaunchdService(input: {
  dataDir: string;
  port: number;
  plistDir: string;
  write: WriteInitLaunchdPlistOptions;
}, validateAfterWrite = validateInitPlistAfterWrite): Promise<InitLaunchdOutcome> {
  const { dataDir, port, plistDir, write } = input;
  const uid = currentUid();
  const domain = launchdGuiDomain(uid);
  const lines: InitLaunchdLine[] = [];
  const out = (text: string) => lines.push({ stream: "out", text });
  const err = (text: string) => lines.push({ stream: "err", text });

  const refuseInvalidPlist = (
    prior: FileSnapshot,
    frame: (refusal: { why: string; fix: string }, putBack: ReturnType<typeof putInitPlistBack>) => void,
  ): InitLaunchdOutcome | null => {
    const refusal = validateAfterWrite(write);
    if (refusal === null) return null;
    const putBack = putInitPlistBack(write.plistPath, prior);
    frame(refusal, putBack);
    return { kind: putBack.ok ? "skipped" : "uncertain", lines };
  };

  const legacyPath = launchdPlistPath(LEGACY_LAUNCHD_LABEL, plistDir);
  const legacyRoot = existsSync(legacyPath) ? readPlistRootPath(legacyPath) : null;
  const legacyOwned = legacyRoot !== null && resolve(legacyRoot) === resolve(dataDir);

  if (!legacyOwned) {
    // A foreign or unattributable legacy plist is left alone (flair#966); the
    // helper prints why. With no legacy plist it is a no-op.
    if (existsSync(legacyPath)) cleanupLegacyLaunchdPlist(dataDir, plistDir, realLaunchctlCommand, uid);

    // flair#2085: with no owned legacy job, the writer may write, repoint or
    // leave the plist unchanged. Validate the target (a thrown lint refuses).
    // On failure, attempt rollback; failure returns `uncertain`. No launchctl
    // mutation occurs on this path. Refuse an unsafe snapshot before writing.
    const priorNew = snapshotFile(write.plistPath);
    if (priorNew.kind === "symlink") {
      err(`⚠️  Launchd: not registered — ${write.plistPath} is a symbolic link, so no plist was written.`);
      err(`   Fix: move or remove the symbolic link at ${write.plistPath}, then re-run 'flair init'.`);
      return { kind: "skipped", lines };
    }
    const unreadableNew = unreadableSnapshot([[write.plistPath, priorNew]]);
    if (unreadableNew) {
      err(`⚠️  Launchd: not registered — ${unreadableNew} could not be safely snapshotted, so it could not be put back. No plist was written.`);
      return { kind: "skipped", lines };
    }

    const outcome = await writeInitLaunchdPlist(write);
    if (outcome.kind === "refused") return { kind: "refused", lines: [{ stream: "err", text: `Error: ${outcome.detail}` }] };

    const refused = refuseInvalidPlist(priorNew, (refusal, putBack) => {
      err(`⚠️  Launchd: not registered — ${refusal.why}. ${putBack.text}.`);
      if (!putBack.ok) {
        err(`   Fix: remove ${write.plistPath} (its loadability is unverified and rollback failed); then ${refusal.fix}`);
      } else {
        err(`   Fix: ${refusal.fix}`);
      }
    });
    if (refused) return refused;

    return reportInitLaunchd(dataDir, port, write, outcome, lines);
  }

  const keptLegacy = `Nothing was unloaded or removed: the legacy job ${LEGACY_LAUNCHD_LABEL} and its plist at ${legacyPath} were left as they were`;

  // An owned legacy registration. Retiring it may stop the instance (when its
  // job is what serves), so the preflight gates EVERYTHING below.
  const loadability = observeLaunchdLoadability(write.label);
  if (!loadabilityAllowsAttempt(loadability)) {
    const problem = loadability as Exclude<LaunchdLoadability, { state: "available" } | { state: "not-applicable" }>;
    err(
      `⚠️  Launchd: not re-registered — ${describeLoadabilityProblem(problem)}. ${keptLegacy}, and no new ` +
        "plist was written (two plists for one data directory would give launchd two jobs for it).",
    );
    err(`   Fix: ${loadabilityRemedy(problem, uid, "flair init")}.`);
    return { kind: "skipped", lines };
  }

  // flair#2040: what is the legacy job doing? Only PROVEN answers license a
  // boot-out. The role is:
  //   absent  - launchctl says the job is not loaded: nothing to boot out;
  //   idle    - launchd lists the job with no process, or runs a process that
  //             is identified as NOT the one serving this instance;
  //   serving - launchd's pid IS the identified serving pid;
  //   unknown - anything else (the job's state cannot be read, launchd's pid is
  //             not visible from here, or the serving process cannot be
  //             identified). Unknown is treated as possibly serving — and since
  //             neither a boot-out nor a verified replacement is possible on
  //             unknown evidence, init refuses.
  const presence = launchdJobPresence(realLaunchctlCommand, domain, LEGACY_LAUNCHD_LABEL);
  const servingPid = resolveInstanceServingPid(dataDir, port);
  const legacyJob = presence === "loaded"
    ? readLaunchctlJobState(LEGACY_LAUNCHD_LABEL, realLaunchctlLister)
    : { registered: false, pid: null, lastExitStatus: null };
  const role: "absent" | "idle" | "serving" | "unknown" =
    presence === "absent" ? "absent"
      : presence === "unknown" ? "unknown"
        : legacyJob.registered && legacyJob.pid === null ? "idle"
          : legacyJob.pid !== null && servingPid !== null
            ? (legacyJob.pid === servingPid ? "serving" : "idle")
            : "unknown";
  if (role === "unknown") {
    const why = presence === "unknown"
      ? `'launchctl print ${domain}/${LEGACY_LAUNCHD_LABEL}' could not say whether it is loaded`
      : !legacyJob.registered
        ? `it is loaded in ${domain}, but launchd's process for it is not visible from this session`
        : `launchd runs it as process ${legacyJob.pid}, but the process serving this instance could not be identified ` +
          `(no live hdb.pid, and no listener found on port ${port})`;
    err(
      `⚠️  Launchd: not re-registered — the legacy job ${LEGACY_LAUNCHD_LABEL} may be the process serving this instance: ` +
        `${why}. ${keptLegacy}, and no new plist was written.`,
    );
    err("   Fix: restart Flair so it rewrites its hdb.pid ('flair restart'), or make lsof available, then re-run 'flair init'.");
    return { kind: "skipped", lines };
  }
  if (role === "serving") {
    // Replacing a serving job is a boot path: the replacement runs THIS
    // package's Harper, which may be older than the store (flair#1093). Refuse
    // here, before anything is unloaded or written.
    try {
      guardEngineNotBackwards(dataDir);
    } catch (e: any) {
      if (!e?.engineBackwards) throw e;
      err(`⚠️  Launchd: not re-registered — ${e.message} ${keptLegacy}.`);
      return { kind: "skipped", lines };
    }
  }

  // The prior bytes a failed hand-off would put back. A plist that exists but
  // cannot be read cannot be put back: refuse before anything is written.
  const priorNew = snapshotFile(write.plistPath);
  const priorLegacy = snapshotFile(legacyPath);
  if (priorNew.kind === "symlink") {
    err(`⚠️  Launchd: not re-registered — ${write.plistPath} is a symbolic link, so no new plist was written. ${keptLegacy}.`);
    err(`   Fix: move or remove the symbolic link at ${write.plistPath}, then re-run 'flair init'.`);
    return { kind: "skipped", lines };
  }
  const unreadable = unreadableSnapshot([[write.plistPath, priorNew], [legacyPath, priorLegacy]]);
  if (unreadable) {
    err(`⚠️  Launchd: not re-registered — ${unreadable} could not be safely snapshotted, so it could not be put back. ${keptLegacy}.`);
    return { kind: "skipped", lines };
  }

  // The writer may write, repoint or leave the plist unchanged. Validate the
  // target while the instance is up.
  const outcome = await writeInitLaunchdPlist(write);
  if (outcome.kind === "refused") {
    return {
      kind: "refused",
      lines: [
        { stream: "err", text: `Error: ${outcome.detail}` },
        { stream: "err", text: `${keptLegacy}.` },
      ],
    };
  }
  const refused = refuseInvalidPlist(priorNew, (refusal, putBack) => {
    err(
      `⚠️  Launchd: not re-registered — ${refusal.why}. Nothing was unloaded: the legacy job ${LEGACY_LAUNCHD_LABEL} ` +
        `and its plist at ${legacyPath} were left as they were, and ${putBack.text}.`,
    );
    if (!putBack.ok) {
      err(
        `   Fix: remove ${write.plistPath} (beside the legacy plist, launchd would load two jobs for this data ` +
          `directory at the next login); then ${refusal.fix}`,
      );
    } else {
      err(`   Fix: ${refusal.fix}`);
    }
  });
  if (refused) return refused;

  if (role !== "serving") {
    // PROVEN not serving (absent, or idle): retiring it stops nothing.
    const cleanup = cleanupLegacyLaunchdPlist(dataDir, plistDir, realLaunchctlCommand, uid);
    if (cleanup.action === "unload-unconfirmed") {
      // flair#2040: the legacy job could not be shown unloaded, and the helper
      // KEPT its plist. Rollback attempts to restore the target's prior state;
      // the result is uncertain even if rollback succeeds.
      const putBack = putInitPlistBack(write.plistPath, priorNew);
      err(
        `⚠️  Launchd: not re-registered — the legacy job ${LEGACY_LAUNCHD_LABEL} could not be shown unloaded ` +
          `(${cleanup.unloadFailed}), so it may still be loaded. Its plist at ${legacyPath} was left in place, and ${putBack.text}.`,
      );
      err(`   Fix: launchctl bootout ${domain}/${LEGACY_LAUNCHD_LABEL}, then re-run 'flair init'.`);
      return { kind: "uncertain", lines };
    }
    return reportInitLaunchd(dataDir, port, write, outcome, lines);
  }

  // flair#2034: what the writer did to the new plist, where no write happened
  // (a plist that may not be re-pointed; a deliberate node pin). Both stay true
  // whatever the hand-off below does, so they are said up front, with no check
  // mark. A re-point is said only once the job it was loaded into is verified:
  // any failure below puts the pre-re-point bytes back.
  if (outcome.kind === "not-repointed") err(`Launchd service left unchanged — ${outcome.detail}`);
  if (outcome.kind === "unchanged" && outcome.pinnedNode) out(`Launchd plist left as it is — ${outcome.pinnedNode}`);

  // The legacy job IS the serving instance: replace it and verify, or restore.
  // flair#3232: either way the process serving the instance may have changed,
  // so this command's cached credential checks are forgotten on every exit
  // from this block, and init's next request through the credential guard
  // (the soul wizard's api() writes) checks the serving process afresh.
  const legacyPid = legacyJob.pid!;
  try {
    try {
      const gone = ensureLaunchdJobAbsent({ run: realLaunchctlCommand, domain, label: LEGACY_LAUNCHD_LABEL });
      if (gone !== null) throw new Error(`could not unload the legacy job: ${gone}`);
      await waitForProcessExit(legacyPid, STARTUP_TIMEOUT_MS);
      unlinkSync(legacyPath);
      const bounceAt = Date.now();
      unlinkStaleOpsSocket(dataDir);
      loadLaunchdJob({ run: realLaunchctlCommand, domain, label: write.label, plistPath: write.plistPath, strict: true });
      await waitForHealth(port, write.adminUser, write.adminPass, STARTUP_TIMEOUT_MS);
      await verifyHttpListenerOwnershipOrExit(port, dataDir, readLaunchctlJobState(write.label, realLaunchctlLister).pid);
      // STRICT: launchd's pid must be the IDENTIFIED serving pid (flair#2040).
      const after = observeLaunchdManagement(dataDir, port);
      const verdict = verifyLaunchdManagement(after);
      if (!verdict.verified) throw new Error(after.detail);
      await readyOpsSocketPostureAfterStart(dataDir, { notBeforeMs: bounceAt });
      out(`Migrated launchd service off the legacy label (${LEGACY_LAUNCHD_LABEL}) → ${write.label}; ${verdict.detail} ✓`);
      if (outcome.kind === "repointed") {
        out(`   Its plist was re-pointed at this CLI's install tree before it was loaded (${outcome.detail}).`);
      }
      return { kind: "managed", lines };
    } catch (e: any) {
      const cause = e?.message ?? String(e);
      if (isProcessAlive(legacyPid) && existsSync(legacyPath) && (await probeHealth(port)).kind === "ok") {
        // Nothing was stopped: the legacy job's process still serves.
        restoreFile(write.plistPath, priorNew);
        err(`⚠️  Launchd: not re-registered — ${cause}. The legacy job's process is still serving; its plist was left as it was.`);
        return { kind: "skipped", lines };
      }
      return await restoreLegacyAfterFailedMigration({ dataDir, port, write, domain, legacyPath, priorNew, priorLegacy, cause, lines });
    }
  } finally {
    forgetCommandInstanceGuards();
  }
}

/** The plist writer's outcome when it did not refuse: written, unchanged, re-pointed or not re-pointed (flair#2034). */
type InitPlistWriteOutcome = Exclude<WriteInitLaunchdPlistResult, { kind: "refused" }>;

/**
 * The status lines for the plist writer's outcome: managed only when VERIFIED
 * (flair#2040). The writer's own result (flair#2034) is reported with it: a
 * plist that may not be re-pointed names why (no write happened; never a check
 * mark), a re-point names what changed and the restart that makes it take
 * effect, and a deliberate node pin names the hand edit that moves it.
 */
function reportInitLaunchd(
  dataDir: string,
  port: number,
  write: WriteInitLaunchdPlistOptions,
  outcome: InitPlistWriteOutcome,
  lines: InitLaunchdLine[],
): InitLaunchdOutcome {
  if (outcome.kind === "not-repointed") {
    lines.push({ stream: "err", text: `Launchd service left unchanged — ${outcome.detail}` });
  }
  const unchanged = outcome.kind === "unchanged" || outcome.kind === "not-repointed";
  const followUps = (): void => {
    if (outcome.kind === "repointed") {
      // The running process keeps its old tree until launchd starts it again.
      lines.push({ stream: "out", text: "  It takes effect when launchd next starts the service: flair restart" });
    } else if (outcome.kind === "unchanged" && outcome.pinnedNode) {
      // A deliberate node pin is never changed by init; say so, with the hand edit.
      lines.push({ stream: "out", text: `  ${outcome.pinnedNode}` });
    }
  };
  const managed = observeLaunchdManagement(dataDir, port);
  const verdict = verifyLaunchdManagement(managed);
  if (verdict.verified) {
    lines.push({
      stream: "out",
      text: outcome.kind === "repointed"
        ? `Launchd service re-pointed at this CLI's install tree — ${outcome.detail}; ${verdict.detail} ✓`
        : unchanged
          ? `Launchd service already managed — plist unchanged; ${verdict.detail} ✓`
          : `Launchd service registered; ${verdict.detail} ✓`,
    });
    followUps();
    return { kind: "managed", lines };
  }
  const plistLine = outcome.kind === "repointed"
    ? `Launchd plist re-pointed at this CLI's install tree (${outcome.detail})`
    : `Launchd plist ${unchanged ? "unchanged" : "written"} (${write.plistPath})`;
  if (managed.state === "unverified") {
    // launchd runs the job, but nothing identifies the serving process: no
    // claim either way (flair#2040).
    lines.push({ stream: "out", text: `${plistLine} — launchd management is NOT verified: ${managed.detail}.` });
    lines.push({ stream: "out", text: "   Fix: restart Flair so it rewrites its hdb.pid ('flair restart'), or make lsof available, then run 'flair doctor'." });
    followUps();
    return { kind: "unverified", lines };
  }
  // No pid in this line: init names only a process it started (flair#1749) —
  // the serving process may be one it merely found answering the port.
  const loadability = observeLaunchdLoadability(write.label);
  const fromHere = loadabilityAllowsAttempt(loadability)
    ? ""
    : ` From this session it could not be handed over anyway: ${describeLoadabilityProblem(loadability as Exclude<LaunchdLoadability, { state: "available" } | { state: "not-applicable" }>)}.`;
  lines.push({
    stream: "out",
    text:
      `${plistLine} — Flair is running directly, NOT launchd-managed: init starts Flair directly and does not hand a ` +
      `running instance to launchd.${fromHere}`,
  });
  lines.push({
    stream: "out",
    text:
      "   To hand it to launchd, run 'flair doctor --fix' from a console (GUI) login session. " +
      `${RUN_AT_LOAD_NOTE[0].toUpperCase()}${RUN_AT_LOAD_NOTE.slice(1)}; ${DIRECT_PROCESS_GUARD_NOTE}.`,
  });
  followUps();
  return { kind: "direct", lines };
}

/**
 * Bring back the legacy service after replacing it failed (flair#2040): unload
 * the new job and VERIFY it is gone, put both plists back, bootstrap the
 * legacy job and verify it serves — or, if that fails and the legacy job is
 * verified gone, start Flair directly. Each step is an attempt whose outcome is
 * reported; when a job cannot be shown unloaded, nothing further is started
 * (two processes on one data directory is not a restore).
 */
async function restoreLegacyAfterFailedMigration(r: {
  dataDir: string;
  port: number;
  write: WriteInitLaunchdPlistOptions;
  domain: string;
  legacyPath: string;
  priorNew: FileSnapshot;
  priorLegacy: FileSnapshot;
  cause: string;
  lines: InitLaunchdLine[];
}): Promise<InitLaunchdOutcome> {
  const { dataDir, port, write, domain, lines } = r;
  const headline = `⚠️  Launchd: moving the service to ${write.label} failed after the legacy job was unloaded (${r.cause}).`;
  const newPid = readLaunchctlJobState(write.label, realLaunchctlLister).pid;
  const servingNow = resolveInstanceServingPid(dataDir, port);
  const newGone = ensureLaunchdJobAbsent({ run: realLaunchctlCommand, domain, label: write.label });
  if (newGone !== null) {
    lines.push({ stream: "err", text: headline });
    lines.push({
      stream: "err",
      text:
        `   The new job could not be shown unloaded (${newGone}), so the legacy job was NOT reloaded and Flair was ` +
        "NOT started directly — either could run a second instance on this data directory. Flair may be down, or run by the new job.",
    });
    lines.push({ stream: "err", text: `   Fix: launchctl bootout ${domain}/${write.label}, then 'flair init' from a console (GUI) login session.` });
    return { kind: "uncertain", lines };
  }
  for (const pid of new Set([newPid, servingNow])) {
    if (pid !== null) {
      try { await waitForProcessExit(pid, STARTUP_TIMEOUT_MS); } catch { /* the health checks below report it */ }
    }
  }
  try {
    restoreFile(write.plistPath, r.priorNew);
    restoreFile(r.legacyPath, r.priorLegacy);
  } catch (e: any) {
    lines.push({ stream: "err", text: `   putting the plists back FAILED: ${e?.message ?? e}` });
  }
  try {
    loadLaunchdJob({ run: realLaunchctlCommand, domain, label: LEGACY_LAUNCHD_LABEL, plistPath: r.legacyPath, strict: true });
    await waitForHealth(port, write.adminUser, write.adminPass, STARTUP_TIMEOUT_MS);
    await verifyHttpListenerOwnershipOrExit(port, dataDir, readLaunchctlJobState(LEGACY_LAUNCHD_LABEL, realLaunchctlLister).pid);
    const legacy = assessLaunchdManagement({
      platform: process.platform,
      label: LEGACY_LAUNCHD_LABEL,
      plistPath: r.legacyPath,
      instancePid: resolveInstanceServingPid(dataDir, port),
      plistExists: existsSync,
      list: realLaunchctlLister,
    });
    const verdict = verifyLaunchdManagement(legacy);
    lines.push({ stream: "err", text: headline });
    lines.push({
      stream: "err",
      text: verdict.verified
        ? `   Restored: the legacy job ${LEGACY_LAUNCHD_LABEL} is loaded again and serving (${verdict.detail}); both plists are as they were.`
        : `   Partly restored: Flair answers on port ${port} again after reloading the legacy job, but launchd serving it is NOT verified (${legacy.detail}).`,
    });
    lines.push({ stream: "err", text: "   Fix: re-run 'flair init' (or 'flair doctor --fix') from a console (GUI) login session." });
    return { kind: "restored", lines };
  } catch (legacyErr: any) {
    const legacyGone = ensureLaunchdJobAbsent({ run: realLaunchctlCommand, domain, label: LEGACY_LAUNCHD_LABEL });
    if (legacyGone !== null) {
      lines.push({ stream: "err", text: headline });
      lines.push({
        stream: "err",
        text:
          `   Reloading the legacy job failed (${legacyErr?.message ?? legacyErr}), and it could not be shown unloaded ` +
          `(${legacyGone}), so Flair was NOT started directly. Flair may be down, or run by the legacy job.`,
      });
      lines.push({ stream: "err", text: `   Fix: launchctl bootout ${domain}/${LEGACY_LAUNCHD_LABEL}, then 'flair start'.` });
      return { kind: "uncertain", lines };
    }
    try {
      const pid = await startFlairDirect(port, dataDir);
      lines.push({ stream: "err", text: headline });
      lines.push({
        stream: "err",
        text:
          `   Reloading the legacy job failed too (${legacyErr?.message ?? legacyErr}); Flair was restarted directly` +
          `${pid ? ` (pid ${pid})` : ""} and is serving on port ${port} — running directly, NOT launchd-managed. Both plists are as they were.`,
      });
      lines.push({ stream: "err", text: "   Fix: run 'flair doctor --fix' from a console (GUI) login session." });
      return { kind: "restored", lines };
    } catch (directErr: any) {
      lines.push({ stream: "err", text: headline });
      lines.push({
        stream: "err",
        text:
          `   Reloading the legacy job failed (${legacyErr?.message ?? legacyErr}) and starting Flair directly failed ` +
          `(${directErr?.message ?? directErr}): Flair is DOWN.`,
      });
      lines.push({ stream: "err", text: "   Fix: flair start" });
      return { kind: "down", lines };
    }
  }
}

/**
 * Compute the launchd repair plan for `dataDir` (flair#1573 slice b) WITHOUT
 * executing it — the detect + classify + decide half. The doctor command uses
 * this for dry-run / non-`--fix` reporting; `repairLaunchdManagement` (below)
 * reuses it and then executes a `regenerate` or `adopt` plan.
 */
function planLaunchdRepairFor(dataDir: string, port: number): {
  plan: RepairPlan;
  plistPath: string;
  isLegacy: boolean;
  config: Record<string, any> | null;
} {
  // Config authority gate (flair#914): the whole fix is gated on the
  // instance's own harper-config.yaml being readable.
  const config = harperConfigPath(dataDir) ? readHarperConfig(dataDir) : null;
  const configReadable = config !== null;

  // Observe the current state.
  const observation = observeLaunchdManagement(dataDir, port);

  // Classify the plist disposition (ownership guard's first question).
  const { plistPath, isLegacy } = resolveLaunchdLabel(dataDir);
  const disposition = classifyPlist(plistPath, dataDir, {
    exists: existsSync,
    read: (p) => { try { return readFileSync(p, "utf-8"); } catch { return null; } },
    readRootPath: readPlistRootPath,
  });

  // Is a direct (non-launchd) process serving this instance right now?
  const instancePid = resolveInstanceServingPid(dataDir, port);
  const directProcessRunning = instancePid !== null && observation.state !== "managed";

  // Credential before plist (flair#1685): the plan may only authorize a
  // pass-file plist whose launcher argv is satisfiable.
  const adminPassPath = defaultAdminPassPath();
  const adminPass = resolveAdminPassAvailability(adminPassPath);

  const plan = planLaunchdRepair({
    observation,
    disposition,
    plistPath,
    directProcessRunning,
    configReadable,
    adminPassPath,
    adminPass,
    // Hand the instance's own bind values to the PLANNER so an unsupported one
    // (a disabled or unparseable http.port) refuses BEFORE the executor's adopt
    // arm clean-stops the live instance. Deciding this in the executor's writer
    // would bounce first and refuse after — leaving the instance down with a
    // remedy that re-runs this very command.
    configBindValues: config
      ? {
          httpPort: config.http?.port,
          httpSecurePort: config.http?.securePort,
          opsSecurePort: config.operationsApi?.network?.securePort,
        }
      : undefined,
  });
  return { plan, plistPath, isLegacy, config };
}

/**
 * Repair launchd management for `dataDir` (flair#1573 slice b) — the
 * `doctor --fix` launchd repair for a MISSING, CORRUPT, or DETACHED plist.
 *
 * TWO PHASES (flair#2040). The rule for this handoff: the running instance
 * is not stopped, and no launchd job is unloaded, until every check that can
 * be made about the replacement from THIS session has passed; an UNKNOWN
 * answer is a failed check, never a pass.
 *
 *   1. PREPARE (prepareLaunchdRepair) — reads and validation; the running
 *      instance and launchd are untouched:
 *        - the launchd preflight: is the GUI domain reachable from this
 *          session, and is the job enabled there (read-only `launchctl print`
 *          / `print-disabled`, domainPreflightRefusal — `unknown` refuses);
 *        - the engine guard (flair#1093);
 *        - the prior plist/config bytes (an existing file that cannot be read
 *          refuses — it could not be put back) and which jobs are loaded
 *          (an unanswerable `launchctl print` refuses);
 *        - adopt: the direct process is attributed by the liveness machine
 *          (DISAGREEMENT/UNKNOWN refuses); regenerate: the port must be
 *          provably free (nothing identified as serving is not proof that
 *          nothing serves);
 *        - the credential (flair#1685 — proven against the live instance; the
 *          one write this phase can make is that 0600 admin-pass file, and it
 *          stays if a later check refuses);
 *        - the NEW plist is built in memory and validated: every path it names
 *          exists, the launcher and node are executable, the working and data
 *          directories exist, and `plutil -lint` ran and accepted it.
 *   2. COMMIT (commitLaunchdRepair) — boot out any loaded job for this
 *      instance and VERIFY it is gone (so KeepAlive cannot race what follows;
 *      if it cannot be shown gone, stop here, before the direct process is
 *      touched), clean-stop the direct process (adopt), write the plist, load
 *      it with commands that NAME the probed domain (bootstrap/kickstart
 *      gui/<uid>), wait (bounded) while launchd reports a pid for the job and
 *      its port does not answer, and verify STRICTLY: Flair's /Health answers
 *      ok and launchd's pid is the IDENTIFIED serving pid
 *      (judgeLaunchdJobServing), and on adopt the serving pid
 *      changed and the old one is dead (flair#1684/#1685).
 */
async function repairLaunchdManagement(dataDir: string, port: number): Promise<LaunchdRepairResult> {
  const { plan, plistPath, isLegacy, config } = planLaunchdRepairFor(dataDir, port);

  switch (plan.kind) {
    case "no-op":
      return { kind: "no-op", reason: plan.reason, detail: plan.detail };
    case "refuse":
      return { kind: "refused", reason: plan.reason, detail: plan.detail, plistPath: plan.plistPath };
    case "adopt":
    case "regenerate": {
      let prepared: PreparedLaunchdRepair;
      try {
        const outcome = await prepareLaunchdRepair(dataDir, port, plan, plistPath, isLegacy, config!);
        if ("kind" in outcome) return outcome;
        prepared = outcome;
      } catch (err) {
        // Phase 1 stops and unloads nothing and writes no plist, so a throw
        // here is reported as such (it may already have written the admin-pass
        // file — see prepareLaunchdRepair).
        const mapped = mapRepairThrow(err);
        if (mapped.kind === "failed") {
          return { ...mapped, detail: `${mapped.detail} (nothing was stopped or unloaded, and no plist was written)` };
        }
        return mapped;
      }
      return commitLaunchdRepair(prepared);
    }
  }
}

/**
 * A file's state, taken before a repair rewrites it (flair#2040). "absent"
 * ONLY when lstat reports ENOENT. A symlink (including a dangling one) is
 * recorded without following it; init refuses it before writing. Other
 * failures are "unreadable". Neither can be put back as a regular file.
 *
 * `bytes` is the RAW buffer, never a decoded string: a corrupt plist is a
 * repairable case, and decoding invalid UTF-8 replaces those bytes, so a
 * string snapshot would not put the file back as it was.
 */
type FileSnapshot =
  | { kind: "absent" }
  | { kind: "present"; bytes: Buffer; mode: number }
  | { kind: "symlink" }
  | { kind: "unreadable"; error: string };

function snapshotFile(path: string): FileSnapshot {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (err: any) {
    if (err?.code === "ENOENT") return { kind: "absent" };
    return { kind: "unreadable", error: `${err?.code ?? "error"}: ${err?.message ?? err}` };
  }
  if (stat.isSymbolicLink()) return { kind: "symlink" };
  try {
    // O_NOFOLLOW also rejects a link substituted after lstat. Read and stat
    // the same opened file, so a replacement cannot mix bytes with old mode.
    const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile()) return { kind: "unreadable", error: "not a regular file" };
      return { kind: "present", bytes: readFileSync(fd), mode: opened.mode & 0o7777 };
    } finally {
      closeSync(fd);
    }
  } catch (err: any) {
    return { kind: "unreadable", error: `${err?.code ?? "error"}: ${err?.message ?? err}` };
  }
}

/** The first snapshot that could not be taken, as "<path> (<error>)", or null. */
function unreadableSnapshot(entries: Array<[string, FileSnapshot | null]>): string | null {
  for (const [path, snap] of entries) {
    if (snap?.kind === "symlink") return `${path} (symbolic link)`;
    if (snap?.kind === "unreadable") return `${path} (${snap.error})`;
  }
  return null;
}

/**
 * Put a file back as `snapshot` recorded it: rewritten byte-for-byte (the raw
 * buffer) when it was present, removed ONLY when it was proven absent. A
 * symlink or unreadable snapshot is never "restored" as a regular file.
 */
function restoreFile(path: string, snapshot: FileSnapshot): void {
  if (snapshot.kind === "symlink") {
    throw new Error(`not restoring ${path}: its prior state was a symbolic link`);
  }
  if (snapshot.kind === "unreadable") {
    throw new Error(`not restoring ${path}: its prior contents could not be read (${snapshot.error})`);
  }
  if (snapshot.kind === "absent") {
    try { unlinkSync(path); } catch (err: any) { if (err?.code !== "ENOENT") throw err; }
    return;
  }
  writeFileAtomic(path, snapshot.bytes, snapshot.mode, { exactMode: true });
}

interface PreparedLaunchdRepair {
  dataDir: string;
  port: number;
  arm: "adopt" | "regenerate";
  uid: number;
  domain: string;
  label: string;
  plistPath: string;
  plistContent: string;
  /** The pre-flair#693 plist this repair retires, when the instance was registered under it. */
  legacyPlistPath: string | null;
  prior: {
    plist: FileSnapshot;
    legacyPlist: FileSnapshot | null;
    config: { path: string; snapshot: FileSnapshot } | null;
    jobLoaded: boolean;
    legacyJobLoaded: boolean;
    servingPid: number | null;
  };
}

/**
 * `flair doctor --fix`'s credential step for a launchd repair (flair#1685):
 * prove the environment's admin credential against the running instance on
 * `port`, through the credential check (flair#3232) for its HTTP port and the
 * ops endpoint `config` names, then write it 0600 to the admin-pass file.
 * Returns the refusal, and writes no file, when the environment holds no
 * credential, when the check refuses the instance, or when the instance
 * rejects the credential; null after the file is written.
 */
export async function materializeRepairAdminPass(
  port: number,
  config: Record<string, any>,
  resolvedPlistPath: string,
): Promise<LaunchdRepairResult | null> {
  const adminPassPath = defaultAdminPassPath();
  const untouched = "Nothing was stopped, unloaded or rewritten.";
  const candidate = envAdminPass();
  if (!candidate) {
    return {
      kind: "refused",
      reason: "missing-credential",
      detail:
        `refusing to repair the launchd plist: ${adminPassPath} must be written from a credential, ` +
        "but no credential is available in the environment.",
      plistPath: resolvedPlistPath,
    };
  }
  const recorded = recordedOpsBindUrl(config.operationsApi?.network?.port);
  if ("malformed" in recorded) {
    return {
      kind: "refused",
      reason: "missing-credential",
      detail:
        "refusing to repair the launchd plist: Harper's recorded ops bind (operationsApi.network.port) is not a port " +
        "or host:port, so the credential check cannot name the instance's ops endpoint. Set operationsApi.network.port " +
        "in the instance's harper-config.yaml to its ops port (for example 127.0.0.1:9925), then re-run 'flair doctor --fix'. " +
        untouched,
      plistPath: resolvedPlistPath,
    };
  }
  let proof: AdminPassProofResult | null;
  try {
    proof = await proveAdminPassAgainstInstanceResult(port, candidate, recorded.opsUrl);
  } catch (err) {
    if (!(err instanceof InstanceGuardRefusal)) throw err;
    return {
      kind: "refused",
      reason: "missing-credential",
      detail: `refusing to repair the launchd plist: ${err.message} ${untouched}`,
      plistPath: resolvedPlistPath,
    };
  }
  if (proof) {
    const detail = proof.kind === "unverified"
      ? "refusing to repair the launchd plist: could not verify the credential in FLAIR_ADMIN_PASS/HDB_ADMIN_PASSWORD " +
        `against the running instance (${proof.detail}).`
      : "refusing to repair the launchd plist: the credential in FLAIR_ADMIN_PASS/HDB_ADMIN_PASSWORD " +
        `does not authenticate against the running instance (${proof.detail}), so writing it to ` +
        `${adminPassPath} would create a pass file the instance rejects. Run 'flair init' to provision ` +
        "the correct credential.";
    return {
      kind: "refused",
      reason: "missing-credential",
      detail,
      plistPath: resolvedPlistPath,
    };
  }
  writeAdminPassFile(adminPassPath, candidate);
  return null;
}

/**
 * Phase 1 of the repair: every check that can be made without stopping the
 * running instance or changing launchd. Returns a refusal/failure or the
 * prepared repair. Every UNKNOWN answer here refuses (flair#2040): a check
 * that could not be made is not a check that passed.
 *
 * The only write this phase can make is the admin-pass file, and only when the
 * plan must materialize it from an environment credential that authenticated
 * against the running instance; that 0600 file stays if a later check refuses.
 * It is written after every check that does not need it.
 */
async function prepareLaunchdRepair(
  dataDir: string,
  port: number,
  plan: Extract<RepairPlan, { kind: "adopt" | "regenerate" }>,
  resolvedPlistPath: string,
  isLegacy: boolean,
  config: Record<string, any>,
): Promise<PreparedLaunchdRepair | LaunchdRepairResult> {
  const uid = currentUid();
  const domain = launchdGuiDomain(uid);
  const label = launchdLabel(dataDir);
  const plistPath = launchdPlistPath(label);
  const untouched = "Nothing was stopped, unloaded or rewritten.";

  // flair#2040: the launchd preflight comes FIRST. From an ssh session the GUI
  // domain is not reachable, and the load would fail only AFTER the live
  // instance was clean-stopped — leaving Flair down. unavailable / unknown /
  // disabled all REFUSE here: doctor reports an issue, never "fixed".
  const refusal = domainPreflightRefusal(observeLaunchdLoadability(label), uid);
  if (refusal) return { ...refusal, plistPath: resolvedPlistPath };

  // Guard (flair#1093): the repair is a boot path, and an older engine opening
  // a newer store fails at the storage layer minutes later — same refusal as
  // startFlairProcess. A pure read, so it refuses WITHOUT bouncing anything.
  guardEngineNotBackwards(dataDir);

  // The prior state the restore would need. A file that exists but cannot be
  // read cannot be put back: refuse now, before anything is stopped.
  const legacyPlistPath = isLegacy && resolvedPlistPath !== plistPath ? resolvedPlistPath : null;
  const cfgPath = harperConfigPath(dataDir);
  const priorPlist = snapshotFile(plistPath);
  const priorLegacy = legacyPlistPath ? snapshotFile(legacyPlistPath) : null;
  const priorConfig = cfgPath ? { path: cfgPath, snapshot: snapshotFile(cfgPath) } : null;
  const unreadable = unreadableSnapshot([
    [plistPath, priorPlist],
    [legacyPlistPath ?? "", priorLegacy],
    [cfgPath ?? "", priorConfig?.snapshot ?? null],
  ]);
  if (unreadable) {
    return {
      kind: "refused",
      reason: "unreadable-prior-state",
      detail:
        `refusing to repair launchd management: ${unreadable} could not be safely snapshotted, so a failed hand-off ` +
        `could not put it back. ${untouched}`,
      plistPath: resolvedPlistPath,
    };
  }

  // Which jobs are loaded — asked, not assumed. "unknown" refuses: the commit
  // must boot out any loaded job BEFORE the stop, and cannot plan that blind.
  const jobPresence = launchdJobPresence(realLaunchctlCommand, domain, label);
  const legacyPresence = legacyPlistPath ? launchdJobPresence(realLaunchctlCommand, domain, LEGACY_LAUNCHD_LABEL) : "absent";
  if (jobPresence === "unknown" || legacyPresence === "unknown") {
    const which = jobPresence === "unknown" ? label : LEGACY_LAUNCHD_LABEL;
    return {
      kind: "refused",
      reason: "unverifiable",
      detail:
        `refusing to repair launchd management: 'launchctl print ${domain}/${which}' could not say whether the job is ` +
        `loaded. ${untouched}`,
      plistPath: resolvedPlistPath,
    };
  }

  let servingPid: number | null = null;
  if (plan.kind === "adopt") {
    // Adopt: attribute the direct process NOW. A foreign or unattributable
    // process refuses here, before any job is unloaded (flair#1454 machine).
    servingPid = resolveInstanceServingPid(dataDir, port);
    const state = classifyDaemonState(await gatherDaemonEvidence(port, dataDir), { port, dataDir });
    if (state.state === "DISAGREEMENT" || state.state === "UNKNOWN") {
      return {
        kind: "failed",
        detail: `refusing to adopt: ${state.detail} ${untouched}`,
        remedy: ["flair stop", "flair doctor --fix"],
      };
    }
  } else {
    // Regenerate: the planner saw no serving process — but "none identified"
    // is not "none". Require positive evidence that nothing serves the port
    // (ECONNREFUSED) before loading a job that would bind it.
    const health = await probeHealth(port);
    if (health.kind !== "refused") {
      return {
        kind: "refused",
        reason: "unverifiable",
        detail:
          `refusing to repair launchd management: no process was identified as serving this instance, but port ${port} ` +
          `is not free (health probe: ${health.kind}), so something this repair cannot attribute may be serving it. ${untouched}`,
        plistPath: resolvedPlistPath,
      };
    }
  }

  // Credential before plist (flair#1685). When the plan says the pass file must
  // be materialized (an env candidate), PROVE the credential against the live
  // instance BEFORE anything is stopped — then write the 0600 file. Refuse,
  // with no plist and no bounce, when nothing proves.
  const adminPassPath = defaultAdminPassPath();
  if (plan.credential.writeAdminPassFile) {
    const refused = await materializeRepairAdminPass(port, config, resolvedPlistPath);
    if (refused) return refused;
  }
  // Validate the pass file against the launcher's OWN read contract before any
  // plist names it: an existing file that drifted to 0644 must refuse here,
  // never be baked into a plist the launcher will reject at start.
  const passFileProblem = validateAdminPassFileForLauncher(adminPassPath);
  if (passFileProblem) {
    return {
      kind: "refused",
      reason: "missing-credential",
      detail: `refusing to repair the launchd plist: ${passFileProblem}`,
      plistPath: resolvedPlistPath,
    };
  }

  // Build the replacement in memory and validate it BEFORE anything is stopped
  // (flair#2040, flair#1685 hardening): launchctl exits 0 for a job whose
  // program is missing, so a stale launcher or node path would produce a job
  // that never starts — after the live instance was already down. A lint that
  // could not run fails here too.
  const plistContent = buildRepairPlist(dataDir, config);
  const contentProblem = validateLaunchdPlistContent(plistContent);
  if (contentProblem) {
    return {
      kind: "failed",
      detail:
        `refusing to repair launchd management: the plist this repair would install for ${label} cannot be ` +
        `loaded — ${contentProblem}. Nothing was stopped or unloaded, and no plist was written.`,
      remedy: ["npm install -g @tpsdev-ai/flair", "flair doctor --fix"],
    };
  }

  return {
    dataDir,
    port,
    arm: plan.kind,
    uid,
    domain,
    label,
    plistPath,
    plistContent,
    legacyPlistPath,
    prior: {
      plist: priorPlist,
      legacyPlist: priorLegacy,
      config: priorConfig,
      jobLoaded: jobPresence === "loaded",
      legacyJobLoaded: legacyPresence === "loaded",
      servingPid,
    },
  };
}

/** What phase 2 has changed so far — the restore undoes exactly this. */
interface RepairProgress {
  /** The jobs that were loaded before the repair were booted out and verified gone. */
  unloadedPrior: boolean;
  stopped: boolean;
  wrotePlist: boolean;
  removedLegacy: boolean;
  wroteConfig: boolean;
  loaded: boolean;
}

async function commitLaunchdRepair(p: PreparedLaunchdRepair): Promise<LaunchdRepairResult> {
  // flair#3232: this command changes which process serves the instance; its next credentialed request checks it afresh.
  forgetCommandInstanceGuards();
  const done: RepairProgress = { unloadedPrior: false, stopped: false, wrotePlist: false, removedLegacy: false, wroteConfig: false, loaded: false };
  try {
    // 1. Unload whatever launchd holds for this instance FIRST, so KeepAlive
    //    cannot start the job while the direct process is stopping or while the
    //    new plist is loading, and VERIFY it is gone (flair#2040). Such a job is
    //    not serving this instance (the planner only reaches adopt/regenerate
    //    when launchd is not managing it). If it cannot be shown gone, stop here
    //    — before the direct process is touched.
    for (const [loaded, label] of [[p.prior.jobLoaded, p.label], [p.prior.legacyJobLoaded, LEGACY_LAUNCHD_LABEL]] as const) {
      if (!loaded) continue;
      const gone = ensureLaunchdJobAbsent({ run: realLaunchctlCommand, domain: p.domain, label });
      if (gone !== null) throw new Error(`could not unload the loaded job before stopping anything: ${gone}`);
    }
    done.unloadedPrior = p.prior.jobLoaded || p.prior.legacyJobLoaded;
    // 2. Adopt (flair#1573 slice b2): clean-stop the direct process so the new
    //    job does not collide on the port. The captured pid is the evidence the
    //    verify uses to prove the serving pid CHANGED.
    if (p.arm === "adopt") {
      const stop = await stopDirectProcessForAdopt(p.port, p.dataDir);
      if (stop) {
        if (done.unloadedPrior && (stop.failure.kind === "failed" || stop.failure.kind === "refused")) {
          stop.failure.detail += " Previously loaded launchd jobs were unloaded.";
        }
        if (stop.observedExit && stop.failure.kind === "failed") {
          done.stopped = true;
          throw new Error(stop.failure.detail);
        }
        return stop.failure;
      }
      done.stopped = true;
    }
    // 3. Write the validated plist (pass-file mode, no secret: 0644).
    done.wrotePlist = true;
    writeFileAtomic(p.plistPath, p.plistContent, 0o644);
    // flair#1586 / #1581: a SET_CONFIG-less detach (MQTT_* via
    // buildDirectSpawnEnv) can persist mqtt.network as mtls, port,
    // securePort when Harper stored no originals for already-null ports.
    // Adopt SET_CONFIG updates those keys in place and would otherwise
    // leave harper-config.yaml not byte-identical to the first-repair
    // file (port, securePort, mtls). Reorder only those scalar lines
    // before launchd loads so the next persist matches the settled file.
    if (p.prior.config && p.prior.config.snapshot.kind === "present") {
      const { text, changed } = stabilizeMqttNetworkKeyOrder(p.prior.config.snapshot.bytes.toString("utf-8"));
      if (changed) {
        done.wroteConfig = true;
        writeFileAtomic(p.prior.config.path, text, 0o644);
      }
    }
    // A pre-flair#693 legacy plist is retired so it is not orphaned beside the
    // regenerated one (its job was booted out and verified gone in step 1).
    if (p.legacyPlistPath) {
      done.removedLegacy = true;
      // Not best-effort (flair#2040): a legacy plist left beside the new one
      // would give launchd two jobs for this instance at the next login.
      try {
        unlinkSync(p.legacyPlistPath);
      } catch (err: any) {
        if (err?.code !== "ENOENT") throw new Error(`could not remove the legacy plist ${p.legacyPlistPath}: ${err?.code ?? err}`);
      }
    }
    // 4. Load, with commands that name the probed domain (flair#2040). Drop
    //    the pre-bounce leftover socket first so exists() cannot be true on
    //    the dead inode — Darwin #1704 (`9413a80`) chmod'd that leftover for
    //    10s and still read 0755 after Harper bind()d a new file.
    const bounceAt = Date.now();
    unlinkStaleOpsSocket(p.dataDir);
    done.loaded = true;
    loadLaunchdJob({ run: realLaunchctlCommand, domain: p.domain, label: p.label, plistPath: p.plistPath, strict: true });
    // 5. Verify (fail-loud, STRICT: launchd's pid must be the IDENTIFIED
    //    serving pid — an unidentified one is not proof, flair#2040 — AND
    //    Flair's /Health must answer ok). When kickstart returns, the job has
    //    not bound its port yet (flair#1827), and hdb.pid may already name it:
    //    wait, bounded, while launchd reports a pid and nothing answers its
    //    port, then judge the final observation. Any other observation is
    //    judged at once.
    const settled = await awaitLaunchdJobServing({
      observe: async () => {
        // Health first: a port that answers is then visible to the lsof read.
        const health = await probeHealth(p.port);
        return { health, management: observeLaunchdManagement(p.dataDir, p.port) };
      },
      deadlineMs: STARTUP_TIMEOUT_MS,
    });
    const verdict = judgeLaunchdJobServing(settled);
    if (!verdict.verified) throw new Error(verdict.detail);
    // On the adopt arm, port health alone is the green light that lied in
    // #1684: the pre-adopt direct process answered the port the whole time
    // the launchd job was failing to start. Prove the launchd job itself
    // serves — the old pid is dead, the serving pid changed, and it is
    // launchd's reported pid for this label.
    if (p.arm === "adopt") {
      const directPid = p.prior.servingPid;
      // flair#1827: poll — the launchd-started Harper may not have written
      // hdb.pid or bound the port yet. Wait for it to serve (and for the
      // pre-adopt process to be gone), THEN prove identity with
      // verifyAdoptServing UNCHANGED on the final observation.
      const waited = await verifyAdoptServingWithWait({
        observe: () => ({
          directPid,
          managedPid: readLaunchctlJobState(p.label, realLaunchctlLister).pid,
          servingPid: resolveInstanceServingPid(p.dataDir, p.port),
          directPidAlive: directPid !== null && isProcessAlive(directPid),
        }),
        deadlineMs: STARTUP_TIMEOUT_MS,
      });
      if (waited.proof) throw new Error(waited.proof.detail);
    }
    // flair#1701: the launchd bounce (adopt and regenerate) is a first
    // start. The product launcher execs Harper and never chmods, so the
    // new operations-server lands at 0777 & ~umask. Init / start /
    // restart already call this after health; without it here, doctor
    // flags ✗ Ops socket permissions until a second start. Wait for
    // Harper's bind() (HTTP can answer first); ignore leftover mtimes
    // older than bounceAt.
    await readyOpsSocketPostureAfterStart(p.dataDir, { notBeforeMs: bounceAt });
    const detail = p.arm === "adopt"
      ? `adopted the direct-spawned instance into launchd (bounced the live instance): ${verdict.detail}`
      : verdict.detail;
    return { kind: "repaired", detail };
  } catch (err: any) {
    return restoreAfterFailedRepair(p, done, err?.message ?? String(err));
  }
}

/**
 * Undo a failed phase 2 (flair#2040): unload the job this repair loaded and
 * verify it is gone, put the plist/config files back, and — when an instance
 * was serving before the repair and this repair stopped it — restart it
 * DIRECTLY. Every step is an attempt whose outcome is reported: the result is
 * always `failed` (never "fixed"), and its detail says the state the instance
 * was left in, including when that state could not be established.
 */
async function restoreAfterFailedRepair(
  p: PreparedLaunchdRepair,
  done: RepairProgress,
  cause: string,
): Promise<LaunchdRepairResult> {
  const notes: string[] = [];
  // a. Unload the job this repair loaded (or tried to), so KeepAlive cannot
  //    fight the restart, VERIFY it is gone, and wait for its process to exit.
  if (done.loaded) {
    const launchdPid = readLaunchctlJobState(p.label, realLaunchctlLister).pid;
    const servingNow = resolveInstanceServingPid(p.dataDir, p.port);
    const gone = ensureLaunchdJobAbsent({ run: realLaunchctlCommand, domain: p.domain, label: p.label });
    if (gone !== null) {
      // A direct restart now could race the job on the same data directory.
      return {
        kind: "failed",
        detail:
          `${cause}. Undoing it could not be completed: the job this repair loaded could not be shown unloaded (${gone}), ` +
          "so Flair was NOT restarted directly — launchd may still run the new job, or Flair may be down. " +
          "The plist and config files were left as the repair wrote them.",
        remedy: [`launchctl bootout ${p.domain}/${p.label}`, "flair start"],
      };
    }
    for (const pid of new Set([launchdPid, servingNow])) {
      if (pid !== null && pid !== p.prior.servingPid) {
        try { await waitForProcessExit(pid, STARTUP_TIMEOUT_MS); } catch { /* reported by the health probe below */ }
      }
    }
    notes.push(`the launchd job ${p.label} was unloaded again (verified absent)`);
  }
  // b. Put the files back (every snapshot was proven readable in phase 1).
  try {
    if (done.wrotePlist) restoreFile(p.plistPath, p.prior.plist);
    if (done.removedLegacy && p.legacyPlistPath && p.prior.legacyPlist) restoreFile(p.legacyPlistPath, p.prior.legacyPlist);
    if (done.wroteConfig && p.prior.config) restoreFile(p.prior.config.path, p.prior.config.snapshot);
    if (done.wrotePlist || done.removedLegacy || done.wroteConfig) notes.push("the plist and config files were put back as they were");
  } catch (err: any) {
    notes.push(`putting the plist/config files back FAILED (${err?.message ?? err})`);
  }
  if (done.unloadedPrior) {
    notes.push("the launchd job that was loaded before the repair (it was not serving this instance) is not loaded in this session now");
  }
  // c. Bring back the instance that was serving.
  if (p.arm === "adopt") {
    const health = await probeHealth(p.port);
    if (!done.stopped) {
      notes.push(
        health.kind === "ok"
          ? `this repair did not stop the running instance, and Flair is serving on port ${p.port} — directly, NOT under launchd`
          : `this repair did not stop the running instance, but Flair is not answering on port ${p.port} (${health.kind})`,
      );
    } else if (health.kind !== "refused") {
      // The repair stopped the instance, yet the port is not free: something
      // this repair cannot attribute answers or holds it. Starting a second
      // instance on top of it is not a restore.
      return {
        kind: "failed",
        detail:
          `${cause}. The repair had stopped the running instance, and port ${p.port} is not free (${health.kind}) — ` +
          `what holds it could not be attributed, so Flair was NOT restarted directly. ${notes.length ? `Also: ${notes.join("; ")}.` : ""}`.trim(),
        remedy: ["flair status", "flair start"],
      };
    } else {
      try {
        const pid = await startFlairDirect(p.port, p.dataDir);
        notes.push(`Flair was restarted directly${pid ? ` (pid ${pid})` : ""} and is serving on port ${p.port} — running directly, NOT under launchd`);
      } catch (err: any) {
        return {
          kind: "failed",
          detail:
            `${cause}. The repair had stopped the running instance, and restarting it directly FAILED ` +
            `(${err?.message ?? err}): Flair is DOWN. ${notes.length ? `Also: ${notes.join("; ")}.` : ""}`.trim(),
          remedy: ["flair start"],
        };
      }
    }
  } else {
    notes.push("Flair was not running before this repair (its port was free) and was not started");
  }
  return {
    kind: "failed",
    detail: `${cause}. Restored: ${notes.join("; ")}.`,
    remedy: ["flair doctor --fix"],
  };
}

interface AdoptStopOutcome {
  failure: LaunchdRepairResult;
  observedExit: boolean;
}

/**
 * Clean-stop the direct (non-launchd) process serving `dataDir`+`port` for the
 * adopt path (flair#1573 slice b2). Returns a failure outcome when the process
 * cannot be attributed (never stop a foreign process) or the port is still
 * occupied after the stop; returns null when the port is free and the caller
 * should proceed to regenerate + load.
 *
 * Reuses the five-state liveness machine (flair#1454): identity is verified
 * (pidfile + sidecar + start time) before any signal, so a DISAGREEMENT/UNKNOWN
 * verdict refuses rather than gambling on a recycled pid. The stop is SIGTERM +
 * wait for exit — never kill -9.
 */
async function stopDirectProcessForAdopt(port: number, dataDir: string): Promise<AdoptStopOutcome | null> {
  // flair#3232: this command changes which process serves the instance; its next credentialed request checks it afresh.
  forgetCommandInstanceGuards();
  const evidence = await gatherDaemonEvidence(port, dataDir);
  const state = classifyDaemonState(evidence, { port, dataDir });
  const stopDeadline = Date.now() + ADOPT_STOP_TIMEOUT_MS;
  let observedExit = false;
  const failure = (result: LaunchdRepairResult): AdoptStopOutcome => ({ failure: result, observedExit });
  const timeoutResult = (stage: string): LaunchdRepairResult => ({
    kind: "failed",
    detail: `Timed out after ${ADOPT_STOP_TIMEOUT_MS}ms ${stage} for ${dataDir}. No replacement launchd job was loaded.`,
    remedy: [`Inspect ${dataDir}/log/hdb.log; run flair doctor --fix after resolving the stop failure`],
  });
  if (state.state === "RUNNING" || state.state === "WEDGED") {
    let signalResult = "SIGTERM sent";
    try { process.kill(state.pid, "SIGTERM"); }
    catch (err: any) {
      signalResult = err?.code === "ESRCH" ? "SIGTERM found no process (ESRCH)" : `SIGTERM failed (${err?.code ?? "unknown error"})`;
    }
    const identity = verifyIdentity({
      pidfilePid: state.pid,
      sidecar: evidence.identity.kind === "verified" ? readSidecar(dataDir) : { kind: "absent" },
      readStartTime: (pid) => readProcessStartTimeMs(pid, Math.min(stopDeadline, Date.now() + 2_000)),
    });
    const identityObservedAt = Date.now();
    const stopGone = await waitForPidGone(state.pid, stopDeadline);
    if (!stopGone.gone) {
      const liveness = stopGone.last;
      const result = timeoutResult(`waiting for direct Harper process ${state.pid} to exit`);
      const identityDetail = identityObservedAt < stopDeadline
        ? `${identity.kind}, observed at ${new Date(identityObservedAt).toISOString()}`
        : "not observed before the deadline";
      if (result.kind === "failed") result.detail += ` ${signalResult}; not observed to exit before the deadline (liveness: ${liveness.kind}; identity: ${identityDetail}).`;
      return failure(result);
    }
    observedExit = true;
  }
  const stateDecision = decideAdoptStop(state, { kind: "refused" });
  if (stateDecision !== "proceed") return failure(stateDecision);
  let health: HealthResult = { kind: "unreachable" };
  while (Date.now() < stopDeadline) {
    health = await probeHealthBeforeDeadline(port, stopDeadline);
    if (Date.now() >= stopDeadline) break;
    if (health.kind === "refused") break;
    const remaining = stopDeadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(250, remaining)));
  }
  if (Date.now() >= stopDeadline) return failure(timeoutResult(`waiting for port ${port} to free (last health probe: ${health.kind})`));
  const decision = decideAdoptStop(state, health);
  if (decision !== "proceed") return failure(decision);
  const listenerTimeout = Math.min(2_000, stopDeadline - Date.now());
  if (listenerTimeout <= 0) return failure(timeoutResult(`checking the final listener on port ${port}`));
  let output: string;
  let noMatch = false;
  try {
    output = execFileSync("lsof", ["-ti", `:${port}`, "-sTCP:LISTEN"], {
      encoding: "utf-8", timeout: listenerTimeout, killSignal: "SIGKILL",
    });
  } catch (err: any) {
    if (err?.status === 1 && !err?.error && !err?.code && !err?.signal &&
        typeof err?.stdout === "string" && err.stdout.trim() === "" &&
        typeof err?.stderr === "string" && err.stderr.trim() === "") {
      output = "";
      noMatch = true;
    } else {
      return failure({
        kind: "failed",
        detail: `Final listener probe failed for port ${port} (${err?.code ?? err?.signal ?? err?.status ?? "unknown error"}). No replacement launchd job was loaded.`,
        remedy: ["Check lsof; run flair doctor --fix after resolving the probe failure"],
      });
    }
  }
  if (Date.now() >= stopDeadline) return failure(timeoutResult(`checking the final listener on port ${port}`));
  if (noMatch) return null;
  if (typeof output !== "string" || output.trim() === "") {
    return failure({ kind: "failed", detail: `Final listener probe failed for port ${port} (unusable lsof output).`, remedy: ["Check lsof", "flair doctor --fix"] });
  }
  const lines = output.trim().split("\n");
  if (lines.some((line) => !/^[1-9][0-9]*$/.test(line.trim()) || !Number.isSafeInteger(Number(line.trim())))) {
    return failure({ kind: "failed", detail: `Final listener probe failed for port ${port} (unusable lsof output).`, remedy: ["Check lsof", "flair doctor --fix"] });
  }
  const listeners = lines.map(Number);
  if (listeners.length > 0) {
    return failure({
      kind: "failed",
      detail: `port still occupied after stopping the direct process (listener pid ${listeners.join(", ")})`,
      remedy: ["flair stop", "flair doctor --fix"],
    });
  }
  return null;
}

/** The restart flow's exit wait for the old process (flair#2365); injectable for tests. */
type ExitWait = (pid: number, timeoutMs: number) => Promise<void>;
type StopFlairDeps = {
  waitForExit?: ExitWait;
  launchctl?: { list: LaunchctlLister; unload: (plistPath: string) => void };
};

type StopExitOutcome = { pid: number | null; exited: boolean };

/**
 * Stop the local Flair (Harper) process — launchd `stop` on darwin when a
 * plist is present (falling back on failure), otherwise a manual SIGTERM by
 * port. Split out of the old monolithic `restartFlair` (flair#637) so the
 * pre-upgrade snapshot can quiesce the data directory between a stop and a
 * start without duplicating this logic — `restartFlair` is now just
 * `stopFlairProcess` followed by `startFlairProcess`.
 *
 * `dataDir` is REQUIRED and names the instance to stop — it is not a
 * convenience parameter. It used to be resolved internally from
 * `defaultDataDir()`, which meant `flair snapshot create|restore --data-dir
 * <elsewhere>` stopped the DEFAULT instance and reported success
 * (flair#902). A port alone does not identify an instance to launchd; the
 * data dir does, via `resolveLaunchdLabel`.
 *
 * Idempotent-ish: stopping an already-stopped instance is a harmless no-op
 * on both paths (launchctl stop on an unloaded/idle service, or a
 * NOT_RUNNING classification from the liveness machine).
 *
 * Throws when the resolved target provably belongs to a different instance
 * — see assertLaunchdServiceOwnedBy, or a DISAGREEMENT/UNKNOWN verdict from
 * the liveness machine. Callers already treat a failed stop as fatal, which
 * is the point: refusing beats quiescing the wrong install.
 */
export async function stopFlairProcess(
  port: number,
  dataDir: string,
  opts: StopFlairDeps = {},
): Promise<StopExitOutcome> {
  // flair#3232: this command changes which process serves the instance; its next credentialed request checks it afresh.
  forgetCommandInstanceGuards();
  const waitForExit = opts.waitForExit ?? waitForProcessExit;
  let launchdExitFailure: { pid: number; exited: false } | null = null;
  const fallbackOutcome = (outcome: StopExitOutcome): StopExitOutcome => {
    if (!launchdExitFailure) return outcome;
    if (probePidLiveness(launchdExitFailure.pid).kind !== "gone") return launchdExitFailure;
    return { pid: outcome.pid ?? launchdExitFailure.pid, exited: outcome.exited };
  };
  if (process.platform === "darwin") {
    // resolveLaunchdLabel (flair#693) finds whichever label this data dir
    // is currently registered under (new instance-scoped, or a
    // pre-flair#693 legacy install) — stop only needs to operate on
    // whichever exists, no migration.
    const { label, plistPath } = resolveLaunchdLabel(dataDir);
    if (existsSync(plistPath)) {
      // Outside the try below: an ownership refusal must NOT degrade into
      // the port-based fallback, which would go on to signal by port the
      // very instance we just refused to touch.
      assertLaunchdServiceOwnedBy(dataDir, label, plistPath, "stop");
      try {
        const { execSync } = await import("node:child_process");
        // Capture the current PID *before* unloading so callers that
        // immediately restart can verify exit. Without this, waitForHealth
        // can race against the still-shutting-down old process and return
        // success before the new one comes up.
        const oldPid = readHarperPid(dataDir);
        // flair#1022: ask launchd whether the process we are about to wait on
        // is even its job's, BEFORE unloading. When the instance is already
        // running outside launchd — the state a previous fallback leaves
        // behind, and the state a stale plist guarantees — the unload has
        // nothing to signal, so waiting on `oldPid` burns the FULL startup
        // budget and then reports the meaningless
        // "Process <pid> did not exit within 60000ms". That was the first of
        // the reported incident's two 60-second hangs. The unload still runs
        // (a loaded-but-broken job must not be left able to respawn); only the
        // wait is skipped, and the fallback is entered immediately with a
        // reason that names the real condition.
        //
        // Gated on a LIVE recorded PID, and that gate is load-bearing: with no
        // running process there is nothing to wait for and nothing to
        // reattribute, and `stopFlairProcess` is documented as a harmless
        // no-op when the instance is already stopped. Without the gate, an
        // already-stopped instance takes the port fallback, which refuses when
        // it cannot attribute a listener (flair#915) — turning an idempotent
        // stop into a failed restart. Caught by the flair#902/#914 suites.
        //
        // Asked BEFORE the unload, because after it launchd no longer knows
        // the label at all and every answer would be "detached".
        const managed = oldPid !== null && isProcessAlive(oldPid)
          ? assessLaunchdManagement({
            platform: process.platform,
            label,
            plistPath,
            instancePid: oldPid,
            plistExists: existsSync,
            list: opts.launchctl?.list ?? realLaunchctlLister,
          })
          : null;
        // unload stops the job AND prevents KeepAlive from respawning it.
        // launchctl stop alone is insufficient for a KeepAlive job (flair#874).
        try {
          if (opts.launchctl) opts.launchctl.unload(plistPath);
          else execSync(`launchctl unload "${plistPath}"`, { stdio: "pipe" });
        } catch {}
        if (managed && isDetached(managed)) {
          throw new Error(
            `launchd is not running this instance — ${managed.detail}`
            + `${managed.remedy?.length ? ` Fix it with: ${managed.remedy.join(" && ")}` : ""}`,
          );
        }
        if (oldPid) {
          try { await waitForExit(oldPid, STARTUP_TIMEOUT_MS); } catch (err) {
            launchdExitFailure = { pid: oldPid, exited: false };
            throw err;
          }
        }
        removeStaleSidecarIfConfirmedDead(dataDir, oldPid);
        return { pid: oldPid ?? null, exited: true };
      } catch (err: any) {
        console.error(`launchd stop failed, falling back to port-based stop: ${err.message}`);
      }
    }
  }

  // Port-based stop (Linux, or macOS fallback when no launchd plist) — the
  // five-state liveness machine (flair#1454). The old lsof-based tree is
  // REPLACED, not patched: `lsof` absence used to render as "not running", and
  // the pidfile was only consulted to attribute port-derived PIDs. Now the
  // pidfile + identity sidecar are the primary evidence, and the health probe
  // is a cross-check — never the verdict.
  console.log("Stopping...");
  const evidence = await gatherDaemonEvidence(port, dataDir);
  const state = classifyDaemonState(evidence, { port, dataDir });

  switch (state.state) {
    case "RUNNING":
    case "WEDGED": {
      // Identity is already proven for both — killing a wedged daemon is
      // recovery, not a recycled-PID gamble.
      const pid = state.pid;
      try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
      // flair#905 / lrf5: wait for the signalled process to actually exit. A
      // blind sleep is not a guarantee — Harper may be flushing RocksDB
      // WAL/MANIFEST, and the next start fails with a locked data directory if
      // the old process hasn't released it yet.
      let exited = true;
      try { await waitForExit(pid, STARTUP_TIMEOUT_MS); } catch { exited = false; /* best-effort — the restart leg refuses instead (flair#2365) */ }
      // Use the PID the exit probe observed gone; null makes cleanup probe
      // the sidecar's PID. A re-read naming a different PID is left alone.
      removeStaleSidecarIfConfirmedDead(dataDir, exited ? pid : null);
      return fallbackOutcome({ pid, exited });
    }
    case "NOT_RUNNING": {
      // Probe the sidecar's PID before best-effort removal.
      removeStaleSidecarIfConfirmedDead(dataDir);
      return fallbackOutcome({ pid: null, exited: true });
    }
    case "DISAGREEMENT":
    case "UNKNOWN":
      // Deliberately outside any catch: a refusal must reach the caller, not
      // be swallowed as "not running" and reported as a successful stop.
      if (launchdExitFailure && !fallbackOutcome({ pid: null, exited: true }).exited) {
        throw new StopExitWaitError(launchdExitFailure, `refusing to stop: ${state.detail}`);
      }
      throw new Error(`refusing to stop: ${state.detail}`);
  }
}

/**
 * Start the local Flair (Harper) process — launchd `start` on darwin when a
 * plist is present (falling back on failure), otherwise a direct spawn.
 * Counterpart to `stopFlairProcess`; see that function's doc comment.
 *
 * `dataDir` is REQUIRED for the same reason it is on `stopFlairProcess`
 * (flair#902): it, not the port, is what identifies the instance. This
 * function resolved it internally from `defaultDataDir()` too, so the
 * snapshot commands' restart leg brought the DEFAULT instance back up after
 * operating on a `--data-dir` elsewhere.
 */
/**
 * flair#1047's refusal, at the point every boot passes through (flair#1093).
 *
 * It used to live inline in the `start` command's action and nowhere else, so
 * `flair restart`, `flair upgrade` (which restarts by spawning the new CLI with
 * `restart`) and the snapshot paths all booted Harper without it. The guard
 * covered one of the doors, and not the one an ENGINE SWAP comes through — so
 * an upgrade across a storage-format boundary came back as a dead port and a
 * bare exit 1 instead of a refusal naming actor, state and remedy.
 *
 * These same two functions had already drifted once, on the spawn environment:
 * see the note above buildDirectSpawnEnv about `start` setting a host-qualified
 * OPERATIONSAPI_NETWORK_PORT while startFlairProcess set none, silently
 * re-widening the ops API on every restart. Same pair, same shape. This is why
 * the check is a single function called from both rather than a second copy.
 *
 * Throws rather than exiting: `start` wants its own framing and an exit code,
 * while restart/upgrade need the message to travel up as an error. Nothing here
 * decides how it is presented.
 */
function guardEngineNotBackwards(dataDir: string): void {
  const runningHarperVersion = readInstalledHarperVersion(flairPackageDir());
  // No readable engine version means nothing to compare — the pre-stamp case
  // checkEngineVersionBackwards already treats as "not backwards". Refusing here
  // would brick every install written before the stamp existed.
  if (!runningHarperVersion) return;
  const backwardsError = checkEngineVersionBackwards(dataDir, runningHarperVersion);
  if (!backwardsError) return;
  const err: any = new Error(backwardsError);
  err.engineBackwards = true;
  throw err;
}

async function startFlairProcess(port: number, dataDir: string): Promise<void> {
  // flair#3232: this command changes which process serves the instance; its next credentialed request checks it afresh.
  forgetCommandInstanceGuards();
  // Before anything is spawned or launchd is touched: an older engine opening a
  // newer store fails at the storage layer with an error about compression
  // internals, minutes later and nowhere near the cause.
  guardEngineNotBackwards(dataDir);
  if (process.platform === "darwin") {
    // resolveLaunchdLabel (flair#693) finds whichever label this data dir
    // is currently registered under before we attempt anything.
    const { label, plistPath } = resolveLaunchdLabel(dataDir);
    if (existsSync(plistPath)) {
      // Same ownership gate as the stop path (flair#902), and outside the
      // try for the same reason: starting the wrong service would then wait
      // for health on `port`, see the OTHER instance answer, and report
      // success.
      assertLaunchdServiceOwnedBy(dataDir, label, plistPath, "start");
      // flair#2040: preflight BEFORE the load — is the GUI domain reachable
      // from this session, and is the job enabled there? If not, say why and
      // start directly (a running instance beats a down one). The caller
      // (`flair restart`, `flair upgrade`) observes launchd management
      // afterwards and reports a detached instance as such.
      const loadability = observeLaunchdLoadability(launchdLabel(dataDir));
      if (!loadabilityAllowsAttempt(loadability)) {
        console.error(renderStartLaunchdUnavailable("flair", loadability as Exclude<LaunchdLoadability, { state: "available" } | { state: "not-applicable" }>));
      } else {
        let ownerChecked = false;
        try {
          // flair#1022: launchd will not tell us it cannot exec the job.
          // `launchctl load` and `launchctl start` BOTH exit 0 for a plist whose
          // ProgramArguments[0] does not exist (measured, see the module header),
          // so the only way this loop learns anything is by waiting the full
          // startup budget for a port that will never open — the reported
          // incident's second 60-second hang, ending in "did not respond within
          // 60000ms (120 attempts)", an error about a port that says nothing
          // about the cause. The paths in the plist are absolute and checkable
          // with an existsSync, so check them first and turn a two-minute silence
          // into an immediate, named diagnosis. Still falls back — a running
          // instance beats a down one — just without the wait or the mystery.
          // flair#2040: a validation refusal — nothing loaded or unloaded.
          const stalePlist = diagnoseLaunchdPlistPaths(plistPath);
          if (stalePlist) {
            throw new LaunchdValidationRefusal(`${stalePlist.message} Fix it with: ${stalePlist.remedy.join(" && ")}`);
          }
          ensureLaunchdServiceLoaded(dataDir, realLaunchctlCommand);
          await recordManagedStartSidecar(dataDir, port, launchdLabel(dataDir), {
            adminPass: process.env.HDB_ADMIN_PASSWORD ?? "",
          });
          const managedPid = readLaunchctlJobState(launchdLabel(dataDir), realLaunchctlLister).pid;
          await verifyHttpListenerOwnershipOrExit(port, dataDir, managedPid);
          ownerChecked = true;
          readyOpsSocketPosture(dataDir); // flair#763: re-assert socket posture across restart/upgrade
          stampEngineVersionIfRunning(dataDir); // flair#1047: stamp the store with the engine version
          return;
        } catch (err: any) {
          // A foreign HTTP holder is not a launchd start failure to fall back
          // from: a direct start would put a second Harper on the port. Let the
          // typed error reach the caller. A step after the owner check is not a
          // failed launchd attempt either: the job keeps running.
          if (ownerChecked || err instanceof HttpListenerOwnershipError) throw err;
          // flair#2040: start directly only when no job for this instance could
          // start underneath the direct process. A failed LOAD is unloaded again
          // and verified gone; a VALIDATION refusal loaded and unloaded nothing,
          // so nothing is booted out — a loaded job refuses the direct start
          // instead (afterFailedLaunchdAttempt).
          const labels = label === LEGACY_LAUNCHD_LABEL ? [launchdLabel(dataDir), LEGACY_LAUNCHD_LABEL] : [launchdLabel(dataDir)];
          const after = afterFailedLaunchdAttempt("flair", launchdLabel(dataDir), labels, err);
          if (!after.directStart) throw new Error(after.lines.join("\n"));
          for (const line of after.lines) console.error(line);
        }
      }
    }
  }

  await startFlairDirect(port, dataDir);
}

/** The pid recorded under `dataDir`, read with the daemon-evidence precedent. */
export function recordedHttpOwnerPid(dataDir: string): number | null {
  const owner = gatherDaemonOwnerEvidence(dataDir);
  if (owner.pidfile.kind === "present") return owner.pidfile.pid;
  return owner.lastKnownPid ?? null;
}

/** An expected HTTP owner pid, or the reason it could not be established. */
export type { ExpectedHttpOwnerPid };

/**
 * Read-only: the pid recorded for `dataDir` only when the data directory is safe,
 * `hdb.pid` and the sidecar agree, the process's start time matches the
 * sidecar's birth time, and the sidecar records `port` (flair#3324). It writes
 * nothing and never adopts a sidecar; every shortfall returns an explicit reason.
 */
export function resolveExpectedHttpOwnerPid(dataDir: string, port: number): ExpectedHttpOwnerPid {
  const owner = gatherDaemonOwnerEvidence(dataDir);
  if (owner.dataDirUnsafe !== null) return { kind: "unverified", reason: owner.dataDirUnsafe };
  const fault = checkDataDirSafe(dataDir, 0o022); // why the writer left no record of this process
  if (owner.pidfile.kind === "absent") {
    return { kind: "unverified", reason: `hdb.pid is absent in ${dataDir}` };
  }
  if (owner.pidfile.kind === "unreadable") {
    return { kind: "unverified", reason: owner.pidfile.reason };
  }
  if (owner.sidecar.kind === "absent") {
    return { kind: "unverified", reason: fault ?? `flair-daemon.json is absent in ${dataDir}` };
  }
  const sidecar = owner.sidecar;
  if (sidecar.kind !== "present") {
    return { kind: "unverified", reason: sidecar.reason };
  }
  const identity = verifyIdentity({
    pidfilePid: owner.pidfile.pid,
    sidecar,
    readStartTime: readProcessStartTimeMs,
  });
  if (identity.kind !== "verified") {
    return {
      kind: "unverified",
      reason: (identity.kind === "unverified" ? identity.reason : "the sidecar records no pid for this instance") + (fault === null ? "" : `; ${fault}`),
    };
  }
  if (identity.pid !== sidecar.pid || sidecar.port !== port) {
    return {
      kind: "unverified",
      reason: `the sidecar records pid ${sidecar.pid} on HTTP port ${sidecar.port}, not the probed pid ${identity.pid} on port ${port}`,
    };
  }
  return { kind: "verified", pid: identity.pid };
}

/**
 * After a start path's readiness wait, confirm that the processes accepting the
 * dialled HTTP address include this instance's Harper (flair#3324). Both
 * direct-start paths pass their spawned child's pid; init can also pass its
 * recorded pid. A null input yields an unavailable verdict without a fallback.
 * `dial` is the exact address the readiness wait dialled. With a non-empty
 * listener set, it throws a typed error when a known own pid is absent from the
 * set of processes listening on the dialled address. With a readable table and
 * a known own pid, it also throws when no socket is on the port and a TCP probe
 * is refused; that error names no holder. For an unavailable verdict, the owner check prints one line and the
 * start continues.
 */
export async function verifyHttpListenerOwnershipAfterStart(
  port: number,
  dataDir: string,
  ownPid: number | null,
  opts: { dial?: ListenerDial } = {},
): Promise<void> {
  const endpoint = { port };
  const dial = opts.dial ?? HTTP_READINESS_DIAL;
  // The pre-auth observation seam (init fixtures without a real listener)
  // reports the injected pids as the sockets that accept the dial.
  const listeners = occupiedListenerLookupForTests === null
    ? undefined
    : (_ports: readonly number[]) => {
      const pids = occupiedListenerLookupForTests!.pids(port);
      if (pids === null || pids.length === 0) {
        return { kind: "unavailable" as const, reason: "the test listener lookup did not name a listener", remedy: "Set a listener lookup that names this instance." };
      }
      return { kind: "sockets" as const, sockets: pids.map((pid) => ({ port, pid, address: dial.address, family: dial.family })) };
    };
  const verdict = await decideHttpListenerOwner(endpoint, dial, ownPid, listeners ? { listeners } : {});
  if (verdict.kind === "own") return;
  const message = formatHttpListenerOwnerMessage(verdict, { dataDir, ownPid });
  if (message === null) return;
  if (verdict.kind === "unavailable") {
    console.error(message);
    return;
  }
  throw new HttpListenerOwnershipError(message, verdict);
}

/**
 * The same check for a launchd/migration branch. It throws a typed ownership
 * error for the caller's existing catch path, so a migration can restore the
 * legacy job instead of the process exiting mid-restore.
 */
async function verifyHttpListenerOwnershipOrExit(port: number, dataDir: string, ownPid: number | null): Promise<void> {
  await verifyHttpListenerOwnershipAfterStart(port, dataDir, ownPid);
}

/**
 * Start Flair as a DIRECT (non-launchd) process and wait for it to answer —
 * the fallback half of startFlairProcess, and what `doctor --fix` / `init` use
 * to bring back an instance they stopped when the launchd hand-off failed
 * (flair#2040). Returns the spawned pid. Throws when Harper cannot be found or
 * does not answer within the startup budget.
 */
export async function startFlairDirect(port: number, dataDir: string): Promise<number | null> {
  // flair#3232: this command changes which process serves the instance; its next credentialed request checks it afresh.
  forgetCommandInstanceGuards();
  console.log("Starting...");
  const harper = resolveHarperBin(harperSearchRoots());
  if (!harper.path) {
    throw new Error(harperBinNotFoundMessage(harper.searched));
  }
  const bin = harper.path;

  // Match `flair start`: accept either HDB_ADMIN_PASSWORD or FLAIR_ADMIN_PASS.
  // Without this, `flair init --admin-pass X` (which only exports HDB_*
  // to the initial Harper spawn) followed by `flair restart` would silently
  // drop admin credentials — any subsequent auth'd call returns 401.
  const adminPass = process.env.HDB_ADMIN_PASSWORD || process.env.FLAIR_ADMIN_PASS || "";
  // flair#863: the same env `flair start` builds, from the same builder — this
  // path sets no HARPER_SET_CONFIG, and Harper RESTORES the pre-SET_CONFIG
  // original for every key SET_CONFIG had forced whenever that variable is
  // absent (cleanupRemovedEnvVar; see opsNetworkPortValue). This site used to
  // set no OPERATIONSAPI_NETWORK_PORT at all, so every `flair restart` /
  // `flair upgrade` on the non-launchd path silently reverted
  // `operationsApi.network.port` to a bare number in harper-config.yaml and
  // re-bound the ops API to all interfaces — permanently, since the reverted
  // value is what the next boot reads. It also made doctor's
  // `flair init && flair restart` remedy a no-op: the restart undid whatever
  // init had just written.
  const env: Record<string, string> = closedDirectSpawnEnv(process.env, buildDirectSpawnEnv({
    dataDir,
    modelsDir: process.env.FLAIR_MODELS_DIR ?? join(dataDir, "models"),
    httpPort: port,
    httpBindHost: resolveHttpBindHost({}),
    opsPort: resolveOpsPort({ port }),
    opsBindHost: resolveOpsBindHost({}),
    adminUser: DEFAULT_ADMIN_USER,
    adminPass,
  }));

  const proc = spawn(process.execPath, [bin, "run", "."], {
    cwd: flairPackageDir(), env, detached: true, stdio: "ignore",
  });
  proc.unref();

  // Identity sidecar immediately after spawn (flair#1454 decision 3): the
  // attempt succeeds only once hdb.pid names this pid and its birth is known.
  if (proc.pid) writeDaemonSidecar(dataDir, proc.pid, port);

  try {
    await waitForHealth(port, DEFAULT_ADMIN_USER, adminPass, STARTUP_TIMEOUT_MS);
    await verifyHttpListenerOwnershipAfterStart(port, dataDir, proc.pid ?? null);
    readyOpsSocketPosture(dataDir); // flair#763: re-assert socket posture across restart/upgrade
  } finally {
    // The final attempt runs when a step above rejects too; a publication failure
    // must not mask that error. It is skipped once Node has reported the child's exit.
    if (proc.pid && proc.exitCode === null && proc.signalCode === null) {
      try { reportUnrecordedStart(writeDaemonSidecar(dataDir, proc.pid, port)); } catch { /* never mask a health error */ }
    }
  }
  stampEngineVersionIfRunning(dataDir); // flair#1047: stamp the store with the engine version
  return proc.pid ?? null;
}

class StopExitWaitError extends Error {
  constructor(readonly outcome: StopExitOutcome, readonly detail?: string) {
    super(`${detail ? `${detail}. ` : ""}Could not confirm that the old Flair process (pid ${outcome.pid ?? "unknown"}) exited within ${STARTUP_TIMEOUT_MS}ms`);
  }
}

function refuseReplacementAfterExitTimeout(outcome: StopExitOutcome, detail?: string): void {
  if (outcome.exited) return;
  throw new Error(
    `${detail ? `${detail}. ` : ""}Could not confirm that the old Flair process (pid ${outcome.pid ?? "unknown"}) exited within ${STARTUP_TIMEOUT_MS}ms; refusing to start a replacement. `
    + `Stop it, then re-run 'flair restart'.`,
  );
}

type RestartFlairDeps = StopFlairDeps & {
  startReplacement?: (port: number, dataDir: string) => Promise<void>;
  /**
   * Test seams: the platform whose restart path runs, and the Linux restart
   * (through the systemd unit, or direct). `build` gathers the restart's
   * evidence from this host only when called.
   */
  platform?: NodeJS.Platform;
  restartOnLinux?: (build: () => LinuxRestartDeps) => Promise<"systemd" | "direct">;
};

/**
 * The ONE restart mechanism for a local Flair install. Shared by `flair
 * restart` and `flair upgrade`'s post-install restart step (flair#635) so
 * the two never drift into two different ways to bounce the same process.
 * Composed of `stopFlairProcess` + `startFlairProcess` (flair#637) — the
 * pre-upgrade snapshot step calls those two directly with a snapshot taken
 * in between, instead of going through this wrapper.
 *
 * Throws on failure instead of calling process.exit — callers decide how to
 * react (`flair restart` exits 1; `flair upgrade` treats a failed restart as
 * an upgrade failure and may attempt a rollback).
 *
 * Takes `dataDir` explicitly (flair#902) so the instance being bounced is
 * named at the call site rather than assumed from `defaultDataDir()` two
 * frames down.
 */
export async function restartFlair(port: number, dataDir: string, deps: RestartFlairDeps = {}): Promise<void> {
  const startReplacement = deps.startReplacement ?? startFlairProcess;
  const stopForRestart = async (): Promise<void> => {
    let outcome: StopExitOutcome;
    try {
      outcome = await stopFlairProcess(port, dataDir, deps);
    } catch (err) {
      if (err instanceof StopExitWaitError) refuseReplacementAfterExitTimeout(err.outcome, err.detail);
      throw err;
    }
    refuseReplacementAfterExitTimeout(outcome);
  };
  // flair#2034 §2: on Linux, an instance proven to run under a systemd USER
  // unit (found from the serving process's cgroup; its MainPID is that
  // process) is restarted THROUGH that unit, and the unit's new main process
  // must run from the unit's WorkingDirectory. The signal-and-respawn path
  // below would leave a supervised instance running outside its unit — so it
  // is refused, with the systemctl command, when a process it could stop is
  // the MainPID of any other unit, or when its cgroup or that unit's MainPID
  // cannot be read. A process that merely sits in some service's cgroup (a CI
  // runner agent's child: the unit's MainPID is another process) was started
  // directly and is restarted directly.
  //
  // flair#3232: a restart, through a systemd unit or directly, replaces the
  // process that serves the instance, so this command's next credentialed
  // request checks the replacement afresh. The cached checks are forgotten in
  // a `finally`: a restart that throws after the old process was stopped or
  // replaced (a health wait that times out, say) has changed the serving
  // process too, and a caller that carries on (doctor --fix) must not reuse
  // the old process's proof.
  try {
    if ((deps.platform ?? process.platform) === "linux") {
      const linuxRestart = deps.restartOnLinux ?? ((build: () => LinuxRestartDeps) => restartOnLinux(build()));
      const how = await linuxRestart(() => {
        const ev = localPidEvidence(dataDir, port);
        return {
          serving: resolveServingTree(dataDir, port, { local: true }),
          pids: [...(ev.pidFile !== null ? [ev.pidFile] : []), ...(ev.listeners ?? [])],
          procCgroup: readProcCgroup,
          uid: typeof process.getuid === "function" ? process.getuid() : -1,
          unitMainPid: systemdUnitMainPid,
          systemctl: (args) => {
            execFileSync("systemctl", args, { stdio: "pipe", timeout: args[1] === "restart" ? STARTUP_TIMEOUT_MS * 2 : 30_000 });
          },
          waitHealthy: () => waitForHealth(port, DEFAULT_ADMIN_USER, process.env.HDB_ADMIN_PASSWORD ?? "", STARTUP_TIMEOUT_MS),
          afterHealthy: (mainPid) => verifyHttpListenerOwnershipAfterStart(port, dataDir, mainPid),
          unitState: systemdUserUnitState,
          cwdOf: (pid) => {
            try {
              return realpathSync(`/proc/${pid}/cwd`);
            } catch {
              return null;
            }
          },
          samePath: samePathCanonical,
          beforeRestart: (s) => {
            if (s.unitTree !== null && samePathCanonical(s.unitTree, flairPackageDir())) guardEngineNotBackwards(dataDir);
          },
          direct: async () => {
            await stopForRestart();
            await startReplacement(port, dataDir);
          },
          log: (line) => console.log(line),
        };
      });
      if (how === "systemd") {
        readyOpsSocketPosture(dataDir);
        stampEngineVersionIfRunning(dataDir);
      }
    } else {
      await stopForRestart();
      await startReplacement(port, dataDir);
    }
  } finally {
    forgetCommandInstanceGuards();
  }
  // Bust the version-handshake cache so the next preAction nudge re-fetches
  // the LIVE version instead of the pre-restart cached one (the false
  // "server is running <old>" users hit for up to 60s post-upgrade+restart).
  // Same (rootPath, serverUrl) key the preAction hook computes (~line 2189)
  // — must match exactly, or this busts the wrong cache file. Deliberately
  // NOT `dataDir`: the key is whatever the preAction hook computed for THIS
  // process, and using the restarted instance's dir instead would bust a
  // different cache file (or none) and leave the stale entry in place.
  try {
    invalidateHandshakeCache(process.env.ROOTPATH ?? defaultDataDir(), `http://127.0.0.1:${port}`);
  } catch { /* best-effort — never fail a restart over cache cleanup */ }
}

/**
 * Locate the `dist/cli.js` of the flair package installed at `packageRoot`,
 * reading version identity off disk rather than trusting the running process.
 *
 * `packageRoot` is normally `flairPackageDir()` — and the subtlety worth being
 * explicit about is that this path was never the stale thing. An in-place
 * `npm install -g` replaces the CONTENTS of that directory, so post-swap it
 * holds the new version's files; it is the loaded JavaScript, not the path,
 * that is frozen at the old version. Reading package.json back and comparing
 * it against `expectVersion` is what turns "the path exists" into "the new
 * version is really there", and catches the case where npm reported success
 * but installed somewhere else entirely (a custom prefix, a shadowed global).
 */
export type InstalledFlairCli =
  | { ok: true; cliPath: string; version: string }
  | { ok: false; reason: string };

export function resolveInstalledFlairCli(
  packageRoot: string,
  expectVersion: string | null,
  deps: {
    exists?: (p: string) => boolean;
    read?: (p: string) => string;
  } = {},
): InstalledFlairCli {
  const exists = deps.exists ?? existsSync;
  const read = deps.read ?? ((p: string) => readFileSync(p, "utf-8"));
  const cliPath = join(packageRoot, "dist", "cli.js");
  if (!exists(cliPath)) return { ok: false, reason: `no dist/cli.js at ${cliPath}` };
  let version: string;
  try {
    version = (JSON.parse(read(join(packageRoot, "package.json"))) as { version?: string }).version ?? "";
  } catch (err: any) {
    return { ok: false, reason: `could not read ${join(packageRoot, "package.json")}: ${err?.message ?? err}` };
  }
  if (!version) return { ok: false, reason: `${join(packageRoot, "package.json")} declares no version` };
  if (expectVersion && version !== expectVersion) {
    return { ok: false, reason: `${packageRoot} holds ${version}, expected ${expectVersion}` };
  }
  return { ok: true, cliPath, version };
}

/**
 * Restart Flair after a package swap, through the newly installed CLI when one
 * could be located and in-process otherwise.
 *
 * The in-process fallback is deliberate and is NOT a silent one: it announces
 * which path it took and why. A missing/unverifiable new CLI means the swap
 * itself is suspect, and refusing to restart at all would turn a recoverable
 * upgrade into a guaranteed outage — but a fallback nobody can see in the
 * output is how "it restarted fine" and "it restarted with the wrong code"
 * become indistinguishable after the fact.
 *
 * Delegation is limited to the DEFAULT data directory, and that limit is not
 * incidental. The child is `flair restart`, which has no `--data-dir` and
 * therefore restarts `defaultDataDir()` — handing it a `dataDir` that is not
 * the default would restart a different instance and then wait for health on
 * `port` and watch the wrong one answer. That is flair#902 exactly, and the
 * required `dataDir` parameter here exists so the condition is checkable rather
 * than assumed. Today the upgrade path only ever operates on the default
 * install, so this never triggers; if that changes, `flair restart` needs a
 * `--data-dir` before this may delegate.
 *
 * Throws on failure; the caller owns the rollback decision. Returns whether the
 * restart was delegated, so the caller can leave the success line to whichever
 * process actually printed one.
 */
export async function restartAfterUpgrade(
  port: number,
  dataDir: string,
  newCliArg: { cliPath: string; version: string } | null,
): Promise<boolean> {
  // flair#3232: the restart, in process or through the new CLI, changes which
  // process serves the instance, so whichever way it ends, this command's next
  // credentialed request checks the instance afresh.
  try {
    let newCli = newCliArg;
    if (newCli && resolve(dataDir) !== defaultDataDir()) {
      console.error(
        `warning: not delegating the restart to ${newCli.cliPath} — it would restart ${defaultDataDir()}, ` +
        `not ${resolve(dataDir)}. Restarting with this process's own code instead.`,
      );
      newCli = null;
    }
    if (!newCli) {
      await restartFlair(port, dataDir);
      return false;
    }
    console.log(`  (restarting via the newly installed CLI: ${newCli.cliPath} @ ${newCli.version})`);
    const { spawnSync } = await import("node:child_process");
    const res = spawnSync(process.execPath, [newCli.cliPath, "restart", "--port", String(port)], {
      encoding: "utf-8",
      // The child runs the same stop→start→waitForHealth sequence this process
      // would have; give it the full startup budget plus slack for the stop leg
      // rather than killing a restart that is merely slow.
      timeout: STARTUP_TIMEOUT_MS * 3,
      env: process.env,
    });
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    if (res.error) {
      throw new Error(`could not run the newly installed CLI (${newCli.cliPath}): ${res.error.message}`);
    }
    if (res.status !== 0) {
      const detail = (res.stderr ?? "").trim().split("\n").filter(Boolean).pop();
      throw new Error(
        `the newly installed CLI (@tpsdev-ai/flair@${newCli.version}) failed to restart Flair` +
        `${res.signal ? ` (killed by ${res.signal})` : ` (exit ${res.status})`}` +
        `${detail ? `: ${detail}` : ""}`,
      );
    }
    return true;
  } finally {
    forgetCommandInstanceGuards();
  }
}

// ─── flair uninstall ────────────────────────────────────────────────────────────
// Command registration lives in src/commands/uninstall.ts (flair#1636).
// Bind shared cli-locals first so the extracted module never imports this file.
bindUninstallCli({
  configPath,
  defaultDataDir,
  launchdLabel,
  launchdPlistPath,
  listeningPidsOnPort,
  readHarperPid,
  resolveHttpPort,
  LEGACY_LAUNCHD_LABEL,
});
registerUninstall(program);

// ─── flair reembed ────────────────────────────────────────────────────────────
// Command registration lives in src/commands/reembed.ts (flair#1636).
// Bind shared cli-locals first so the extracted module never imports this file.
bindReembedCli({
  privKeyPath,
  resolveHttpPort,
  resolveOpsPort,
  resolveAgentHomeTarget,
  ambiguousInstanceTargetError: AMBIGUOUS_INSTANCE_TARGET_ERROR,
});
registerReembed(program);

// ─── flair test ────────────────────────────────────────────────────────────
// Command registration lives in src/commands/test.ts (flair#1636).
// Bind shared cli-locals first so the extracted module never imports this file.
bindTestCli({
  api,
  resolveBaseUrl,
});
registerTest(program);

// ─── flair deploy ────────────────────────────────────────────────────────────
// Command registration lives in src/commands/deploy.ts (flair#1636).
// Bind shared cli-locals first so the extracted module never imports this file.
bindDeployCli({
  resolveEffectiveOpsUrl,
  fleetSweepCallerExitMessage,
  resolveFabricCredentials,
  shouldRunFleetVerify,
});
registerDeploy(program);

// ─── flair fleet ──────────────────────────────────────────────────────────────
// Command group lives in src/commands/fleet.ts (flair#1624). Bind shared
// helpers first so the extracted module never imports this file.
bindFleetCli({
  resolveFabricCredentials,
});
registerFleet(program);

// ─── flair doctor ────────────────────────────────────────────────────────────
// Command registration lives in src/commands/doctor.ts (flair#1636).
// Bind shared cli-locals first so the extracted module never imports this file.
bindDoctorCli({
  api,
  assessInstallTree,
  checkAgentRegistered,
  classifyOpsSocketPosture,
  configPath,
  defaultDataDir,
  flairPackageDir,
  listeningPidsOnPort,
  persistDefaultInstallCoordinates,
  planLaunchdRepairFor,
  probeFlairReachable,
  readHarperConfig,
  readHttpBindFromConfig,
  readPortFromConfig,
  relativeTime,
  repairLaunchdManagement,
  repointMainServiceUnit,
  resolveExpectedHttpOwnerPid,
  resolveHttpPort,
  verifyDoctorRosterInstance,
  restartFlair,
  resolveOpsPort,
  verifyAuditLog,
  verifySemanticSearch,
  __pkgVersion,
});
registerDoctor(program);

// ─── flair quality ────────────────────────────────────────────────────────────
// Command registration lives in src/commands/quality.ts (flair#1636).
// Bind shared cli-locals first so the extracted module never imports this file.
bindQualityCli({
  api,
  fetchHealthDetail,
  publishOrgEvent,
  relativeTime,
  resolveSigningAgentId,
  __pkgVersion,
});
registerQuality(program);

// ─── flair session snapshot ──────────────────────────────────────────────────
// Command group lives in src/commands/session.ts (flair#1631). Bind shared
// helpers first so the extracted module never imports this file.
bindSessionCli({
  humanBytes,
  relativeTime,
  pkgVersion: __pkgVersion,
});
registerSession(program);


// ─── Memory and Soul commands ────────────────────────────────────────────────

// ─── --entities <csv> (flair#1288) ──────────────────────────────────────────
//
// Shared parse+validate for the `--entities <csv>` option on `memory add`,
// `workspace set`, and `orgevent`. Comma-delimited to match the existing CLI
// list-option convention (`--tags <csv>`, `--derived-from <csv>`); safe
// because no entity grammar admits a comma. Invalid input exits 1 with the
// canonical message — it names the offending values, the `type:value`
// format, and the closed type set (errors must enable a response; same hint
// the attention path's server-side invalid_entity 400 carries). The server
// still re-validates on every write path (resources/entity-vocab.ts via
// Memory/WorkspaceState/OrgEvent) — this client-side gate exists so a typo
// is caught before any signing/network work, with a message a raw 400 body
// never matched.
function parseEntitiesOptionOrExit(csv: string): string[] {
  const { entities, invalid } = parseEntitiesCsv(csv);
  if (invalid.length > 0) {
    console.error(`error: invalid --entities value${invalid.length === 1 ? "" : "s"}: ${invalid.join(", ")}`);
    console.error(`  ${entityFormatHint()}`);
    process.exit(1);
  }
  return entities;
}

const ENTITIES_OPTION_DESCRIPTION =
  "Comma-separated entity vocabulary strings this record touches (type:value from the closed type set, e.g. repo:tpsdev-ai/flair — see docs/entity-vocabulary.md; feeds `flair attention`)";

// ─── flair memory ────────────────────────────────────────────────────────────
// Command group lives in src/commands/memory.ts (flair#1621). Bind shared
// helpers first so the extracted module never imports this file.
bindMemoryCli({
  resolveEffectiveOpsUrl,
  api,
  resolveBaseUrl,
  resolveSigningAgentId,
  addSharedCredentialOptions,
  addSharedIdentityOption,
  resolveOpsPort,
  resolveHttpPort,
  parseEntitiesOptionOrExit,
  ENTITIES_OPTION_DESCRIPTION,
  resolveFabricCredentials,
});
registerMemory(program);

// ─── flair search ────────────────────────────────────────────────────────────
// Command registration lives in src/commands/search.ts (flair#1636).
// Bind shared cli-locals first so the extracted module never imports this file.
bindSearchCli({
  resolveBaseUrl,
  resolveSigningAgentId,
});
registerSearch(program);

// ─── flair bootstrap ────────────────────────────────────────────────────────────
// Command registration lives in src/commands/bootstrap.ts (flair#1636).
// Bind shared cli-locals first so the extracted module never imports this file.
bindBootstrapCli({
  resolveBaseUrl,
  resolveSigningAgentId,
  credentialOpsUrl,
});
registerBootstrap(program);

// ─── flair relationship ──────────────────────────────────────────────────────
// Command group lives in src/commands/relationship.ts (flair#1634). Bind shared
// helpers first so the extracted module never imports this file.
bindRelationshipCli({
  api,
  resolveSigningAgentId,
});
registerRelationship(program);


// ─── flair soul ──────────────────────────────────────────────────────────────
// Command group lives in src/commands/soul.ts (flair#1622). Bind shared
// helpers first so the extracted module never imports this file.
bindSoulCli({
  api,
  resolveSigningAgentId,
  addSharedCredentialOptions,
});
registerSoul(program);

// ─── flair bridge ────────────────────────────────────────────────────────────
// Command group lives in src/commands/bridge.ts (flair#1628). Bind shared helpers
// first so the extracted module never imports this file.
bindBridgeCli({
  api,
  resolveHttpPort,
});
registerBridge(program);


// ─── flair backup ────────────────────────────────────────────────────────────
// Command registration lives in src/commands/backup.ts (flair#1636).
// Bind shared cli-locals first so the extracted module never imports this file.
bindBackupCli({
  addSharedCredentialOptions,
  resolveHttpPort,
  resolveOpsPort,
  resolveOpsTarget,
  resolveOpsUrlFromTarget,
});
registerBackup(program);

// ─── flair restore ────────────────────────────────────────────────────────────
// Command registration lives in src/commands/restore.ts (flair#1636).
// Bind shared cli-locals first so the extracted module never imports this file.
bindRestoreCli({
  credentialOpsUrl: (baseUrl: string) => credentialOpsUrl(baseUrl),
  resolveHttpPort,
});
registerRestore(program);

// ─── flair backup-approval ───────────────────────────────────────────────────
// Command registration lives in src/commands/backup-approval.ts (flair#2664).
// Bind shared cli-locals first so the extracted module never imports this file.
bindBackupApprovalCli({
  addSharedCredentialOptions,
  resolveOpsPort,
});
registerBackupApproval(program);

// ─── flair export ────────────────────────────────────────────────────────────
// Command registration lives in src/commands/export.ts (flair#1636).
// Bind shared cli-locals first so the extracted module never imports this file.
bindExportCli({
  credentialOpsUrl: (baseUrl: string) => credentialOpsUrl(baseUrl),
  privKeyPath,
  resolveHttpPort,
});
registerExport(program);

// ─── flair import ────────────────────────────────────────────────────────────
// Command registration lives in src/commands/import.ts (flair#1636).
// Bind shared cli-locals first so the extracted module never imports this file.
bindImportCli({
  b64url,
  privKeyPath,
  resolveEffectiveOpsUrl,
  resolveHttpPort,
  resolveOpsPort,
});
registerImport(program);

// ─── flair inspect ────────────────────────────────────────────────────────────
// Command registration lives in src/commands/inspect.ts (flair#1636).
registerInspect(program);

// ─── flair migrate ────────────────────────────────────────────────────────────
// Command registration lives in src/commands/migrate-harness-memory.ts (flair#1636).
// Bind shared cli-locals first so the extracted module never imports this file.
bindMigrateHarnessMemoryCli({
  resolveHttpPort,
});
registerMigrateHarnessMemory(program);

// ─── flair presence ─────────────────────────────────────────────────────────
// Command group lives in src/commands/presence.ts (flair#1633). Bind shared
// helpers first so the extracted module never imports this file.
bindPresenceCli({
  resolveBaseUrl,
  resolveSigningAgentId,
});
registerPresence(program);


// ─── flair workspace ─────────────────────────────────────────────────────────
// Command group lives in src/commands/workspace.ts (flair#1635). Bind shared
// helpers first so the extracted module never imports this file.
bindWorkspaceCli({
  resolveBaseUrl,
  resolveSigningAgentId,
  parseEntitiesOptionOrExit,
  ENTITIES_OPTION_DESCRIPTION,
});
registerWorkspace(program);


// ─── flair orgevent ────────────────────────────────────────────────────────────
// Command registration lives in src/commands/orgevent.ts (flair#1636).
// Bind shared cli-locals first so the extracted module never imports this file.
bindOrgeventCli({
  parseEntitiesOptionOrExit,
  resolveBaseUrl,
  resolveSigningAgentId,
  ENTITIES_OPTION_DESCRIPTION,
});
registerOrgevent(program);

// ─── flair attention ────────────────────────────────────────────────────────────
// Command registration lives in src/commands/attention.ts (flair#1636).
// Bind shared cli-locals first so the extracted module never imports this file.
bindAttentionCli({
  resolveBaseUrl,
  resolveSigningAgentId,
});
registerAttention(program);

// ─── flair help ──────────────────────────────────────────────────────────────
// Command registration lives in src/commands/help.ts (flair#2887).
registerHelp(program);

// Parse argv and run the CLI. Exported so the CommonJS preflight shim
// (cli-shim.cts → dist/cli-shim.cjs, the real bin entry) can invoke it after
// its Node-version check passes. The shim imports this module, so import.meta.main
// is false there — without this explicit entry point the CLI would load but never run.
async function runCli(): Promise<void> {
  // flair#1134 — npm ≥12 blocks install scripts by default, so the
  // postinstall PATH warning cannot fire there; the first thing of ours
  // that executes is this CLI, reached via npx / absolute path / a PATH
  // fixed-for-one-shell. Spawn-free (prefix derived from this file's own
  // location), validated (the derived bin dir must really hold flair),
  // TTY-gated (no per-run noise for automation), and skipped for `doctor`,
  // which prints the full finding itself. Must never break the CLI.
  if (process.argv[2] !== "doctor") {
    try {
      const banner = cliBootPathWarning({
        packageDir: resolve(dirname(fileURLToPath(import.meta.url)), ".."),
        pathEnv: process.env.PATH,
        shell: process.env.SHELL,
        stderrIsTTY: process.stderr.isTTY === true,
      });
      if (banner) console.error(banner);
    } catch { /* a diagnostic must never take down the CLI */ }
  }
  // A bare `flair` (no command) is a help request, not a usage error — show
  // help and exit 0, rather than commander's default (help + exit 1). Flags
  // like -h/--help/-v have argv beyond the binary and fall through to
  // commander, which already exits 0 for them.
  if (process.argv.length <= 2) {
    program.outputHelp();
    process.exit(0);
  }
  try {
    await program.parseAsync();
  } catch (err: any) {
    // A write that crossed its whole-request deadline may have committed.
    // Report it exactly as `flair rem` does and exit 3 ("unknown"), so every
    // command that lets the error propagate gives the same answer.
    if (err instanceof ApiRequestOutcomeUnknown) exitUnknownOutcome(err);
    // A credential-guard refusal (flair#3232) names the actor, state and
    // remedy; nothing was sent.
    if (err instanceof InstanceGuardRefusal) {
      console.error(err.message);
      process.exit(1);
    }
    // Errors the API layer already translated (flair#1719) carry a sentence
    // naming the actor, state and remedy; print it without the undici stack.
    // An ApiHttpError (flair#3568) is one line too: the status and, if there is
    // one, the reason, already redacted.
    const httpError = err instanceof ApiHttpError;
    if (httpError || (err && typeof err === "object" && err.flairFriendly === true)) {
      console.error(httpError ? `Error: ${err.message}` : err.message);
      // flair#2084 — let the message (such as the Agent seed's refusal and its
      // remedy) reach a piped or backpressured stderr before exiting.
      await new Promise<void>((resolve) => {
        process.stderr.write("", () => resolve());
      });
      process.exit(1);
    }
    throw err;
  }
}

// Run CLI directly when this file is the entry point — covers `node dist/cli.js`,
// `bun src/cli.ts`, and the test harness (which spawns src/cli.ts under bun).
// The packaged bin goes through cli-shim.cjs → runCli() instead.
if (import.meta.main) {
  await runCli();
}

// ─── Exported for testing ─────────────────────────────────────────────────────
export { classifyKeysDir, applyKeyPrune, resolvePruneKeysDir } from "./commands/keys.js";
export type { KeysPruneEntry, KeysPruneResult } from "./commands/keys.js";

export {
  runFederationSyncOnce,
  persistLocalPeerLastSyncAt,
  runFederationWatch,
  federationStatusUrlSetting,
  describeFederationStatusFetchFailed,
  isFederationStatusConnectFailure,
  rewriteFederationStatusFetchFailed,
  isFederationStatusAuthFailure,
  isFederationStatusAuthRemedy,
};

export {
  describeFederationPairHubAccessError,
  describeFederationPairLocalAccessError,
  rewriteFederationPairHubAccessError,
  rewriteFederationPairLocalAccessError,
};

export {
  categorizeForHygiene,
  HYGIENE_TEST_CONTENT_PATTERNS,
};
export type { HygieneRow, HygieneCategory, HygieneOptions } from "./commands/memory.js";

export {
  formatCandidateLine,
  describeReflectError,
  validatePromoteOpts,
  validateRejectOpts,
  decideCandidateAction,
  derivePromotedTags,
  derivePromotedVisibility,
  validateHumanReviewerId,
  isMachineReviewerId,
  ADK_SCOPE_TAG_PREFIX,
  CONTINUITY_SCOPE_TAG_PREFIX,
  MACHINE_REVIEWER_PREFIX,
  MACHINE_REVIEWER_ADK_AUTO_PROMOTE,
} from "./commands/rem.js";
export type { SourceMemoryFetch, PromotedTagsDecision } from "./commands/rem.js";

export {
  grantMcpClient,
  revokeMcpClient,
  readMcpClientManifest,
  buildMcpGrantConfig,
  defaultMcpClientManifestPath,
  McpClientNameExistsError,
  McpClientAgentIdCollisionError,
  McpClientNotFoundError,
} from "./commands/mcp.js";
export type {
  McpClientManifestEntry,
  McpGrantParams,
  McpGrantDeps,
  McpGrantResult,
  McpRevokeParams,
  McpRevokeDeps,
} from "./commands/mcp.js";

export {
  runCli,
  resolveKeyPath,
  buildEd25519Auth,
  readPortFromConfig,
  readOpsBindFromConfig,
  readOpsPortFromConfig,
  writeConfig,
  resolveHttpPort,
  resolveOpsPort,
  resolveOpsBindHost,

  // Harper's own config — the per-instance port record (flair#914)
  harperConfigPath,
  readHarperConfig,
  readPortFromHarperConfig,
  persistDefaultInstallCoordinates,

  resolveTarget,
  resolveOpsTarget,
  resolveEffectiveOpsUrl,
  resolveOpsUrlFromTarget,
  FABRIC_OPS_PORT,
  signRequestBody,
  b64,
  b64url,
  program,
  api,
  VALID_PRESENCE_ACTIVITIES,
  MAX_TASK_LENGTH,
  MAX_WORKSPACE_FIELD_LENGTH,
  MAX_ORGEVENT_SUMMARY_LENGTH,
  MAX_ORGEVENT_DETAIL_LENGTH,

  isLocalBase,
  isLikelyRealSecret,
  shouldShowInlineSecretWarning,
  parseTokenFromFile,
  resolveLocalAdminPass,
  readAdminPassFileSecure,
  DEFAULT_ADMIN_USER,
  resolveAdminUser,

  // launchd label (flair#693)
  LEGACY_LAUNCHD_LABEL,
  launchdLabel,
  launchdPlistPath,
  cleanupLegacyLaunchdPlist,
  resolveLaunchdLabel,
  migrateLegacyLaunchdLabel,
  ensureLaunchdServiceLoaded,

  // launchd management observation (flair#1022)
  observeLaunchdManagement,
  resolveInstanceServingPid,

  // launchd preflight, repair and init registration (flair#2040) — exported so
  // the command-level tests drive them against a stubbed launchctl.
  observeLaunchdLoadability,
  repairLaunchdManagement,
  registerInitLaunchdService,
  validateInitPlistAfterWrite,
  initLaunchdExitCode,
  startFlairProcess,
};

// Shared with `flair status` via src/lib/ops-api-bind.ts (flair#852).
export { detectOpsApiAllInterfacesBind };


export { searchScoringFormula, buildSearchExplain, formatSearchExplain } from "./commands/search.js";
export type { SearchScoringMode, SearchExplain } from "./commands/search.js";
export { isLocalhostUrl, discoverLocalFlairPort } from "./commands/status.js";
export { createDataSnapshot, pruneOldSnapshots, decideUpgradeSnapshotAction, UPGRADE_SNAPSHOT_NUDGE_LINES } from "./commands/upgrade.js";
export type { UpgradeSnapshotDecision } from "./commands/upgrade.js";
export { summarizeDoctorRun } from "./commands/doctor.js";
export { QUALITY_QUIET_THRESHOLD_DAYS, QUALITY_HASH_FALLBACK_DEGRADED_PCT, QUALITY_RECALL_SAMPLE_SIZE, QUALITY_RECALL_K, QUALITY_MEMORY_LIST_SELECT, QUALITY_RECALL_SNAPSHOT_OVERFETCH, qualityRecallSamplePath, qualitySnapshotLookupPath, isDiscriminativeSubject, deriveRecallCue, computeRecallSpotCheck, planRecallSpotCheck, computeQualityReport, fetchRecallSpotCheckData, QUALITY_EVENT_COVERAGE_ABS_THRESHOLD_PCT, QUALITY_EVENT_COVERAGE_DROP_THRESHOLD_PCT, QUALITY_EVENT_STALENESS_ABS_THRESHOLD_PCT, QUALITY_EVENT_RECALL_DROP_THRESHOLD, QUALITY_EVENT_DEDUP_GROWTH_PCT_THRESHOLD, QUALITY_EVENT_DEDUP_GROWTH_ABS_THRESHOLD, buildQualitySnapshot, diffQualitySnapshots, qualitySnapshotSubject, fetchPreviousQualitySnapshot } from "./commands/quality.js";
export type { QualityApi, QualityMetricGap, RecallSpotCheckScore, RecallSpotCheckFetchResult, RecallSampleHealth, RecallSpotCheckPlan, QualityAgentActivity, QualityReport, QualitySnapshotCore, QualityEventKind, QualityEventFinding } from "./commands/quality.js";
