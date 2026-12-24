/**
 * mcp.ts — `flair mcp` command group (flair#1625 / epic #1618).
 *
 * Extracted from src/cli.ts with ZERO behavior change. This file owns the
 * group's commander registration, its action handlers, and the group-specific
 * helpers (the CIMD machine-client manifest + grant/revoke orchestration, and
 * the enable/disable/status readline helpers). Shared CLI helpers
 * (resolveOpsPort, key-path naming, b64url) stay in cli.ts and are bound
 * before register().
 *
 * Compiled with the rest of src/ under tsconfig.check.src.json (strict).
 * Do not import src/cli.ts from here — that would cycle and pull the
 * non-strict entry into the strict check.
 */
import { Command } from "commander";
import { closeSync, existsSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, renameSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { randomBytes } from "node:crypto";

import { dirname, join, sep } from "node:path";
import nacl from "tweetnacl";
import * as render from "../render.js";
import { boundServerText, defaultKeysDir, resolveAdminUser, resolveLocalAdminPass, addAdminPassOptions } from "../lib/auth-resolve.js";
import {
  resolveAgentKeyPath,
  loadEd25519PrivateKeyFromFile,
  signClientAssertion,
  buildTokenRequestForm,
  getMcpAccessToken,
  McpTokenRequestError,
  defaultMcpClientId,
  defaultMcpTokenEndpoint,
  defaultMcpResource,
  defaultMcpIssuer,
  MAX_ASSERTION_LIFETIME_SECONDS,
  clientAssertionAudienceForm,
  resolveClientAssertionAudience,
  oauthMetadataUrl,
  type ClientAssertionAudience,
  type ClientAssertionAudienceForm,
} from "../mcp-client-assertion.js";
import {
  enableMcp,
  refreshMcpOAuthFlag,
  disableMcp,
  mcpStatus,
  checkLocalOriginRefusal,
  issuerOriginRefusal,
  fabricLoopbackRefusal,
  targetOriginRefusal,
  selfVerifyMcpMetadata,
  showIssuerOrigin,
  cimdAllowedHostsFromFlag,
  claudeAiExcludedNote,
  type EnableMcpResult,
  type RefreshMcpFlagResult,
  type SecretsMechanism,
} from "../lib/mcp-enable.js";
import { resolveHome } from "../lib/home.js";
import { invalidAgentIdMessage, isValidAgentId } from "../lib/agent-id-rule.js";
import { isAgentKindInput } from "../lib/principal-kind.js";
import { AgentKeyPathRefusal } from "../lib/key-dir.js";
import { createAgentKeyFile, ensureAgentKeysDir, type KeyFileIdentity } from "../lib/agent-key-file.js";
import { proveLocalInstancePair, type LocalInstancePairProof } from "../lib/local-instance-pair.js";
import { resolveLocalDeleteInstance } from "../lib/local-delete-instance.js";
import {
  insertAgentViaAdminMutation,
  prepareAgentCreation,
  prepareAgentRemoval,
  recheckCommandFor,
  removeAgentViaAdminMutation,
  serverUpgradeRequiredText,
  type RecoveryHint,
} from "../lib/agent-creation.js";

export type McpCli = {
  resolveOpsPort: (opts: { opsPort?: string | number; port?: string | number }) => number;
  privKeyPath: (agentId: string, keysDir: string) => string;
  pubKeyPath: (agentId: string, keysDir: string) => string;
  b64url: (bytes: Uint8Array) => string;
};

let cli: McpCli;

/** Bind shared CLI helpers. cli.ts calls this immediately before register(program). */
export function bindCli(fns: McpCli): void {
  cli = fns;
}

function resolveOpsPort(opts: { opsPort?: string | number; port?: string | number }): number {
  return cli.resolveOpsPort(opts);
}
function privKeyPath(agentId: string, keysDir: string): string {
  return cli.privKeyPath(agentId, keysDir);
}
function pubKeyPath(agentId: string, keysDir: string): string {
  return cli.pubKeyPath(agentId, keysDir);
}
function b64url(bytes: Uint8Array): string {
  return cli.b64url(bytes);
}


// ─── flair mcp grant / revoke / list ───────────────────────────────────────
// flair#746 — named, individually-revocable machine clients for the Model-2
// `/mcp` OAuth surface, completing the #663 client_credentials consumer arc
// with a paved provisioning path ("I have an agent" → "it has credentials
// and an mcp config block").
//
// GROUND TRUTH: the #719/#746 design round described `grant` as minting a
// client via the gated DCR endpoint's client_credentials grant. The
// published plugin does not support that — DCR only registers
// authorization_code/refresh_token clients, and client_credentials tokens
// are minted ONLY for CIMD-resolved clients ("A stored (DCR) record must
// never mint here" — token.js). CIMD (oauth#161, already shipped, consumed
// here via #663's src/mcp-client-assertion.ts) is the machine-client
// registration path that REPLACED DCR for this exact use case — a flair
// Agent + Ed25519 keypair IS the registration; resources/MCPClientMetadata.ts
// serves its CIMD document live, statelessly, on every fetch. `grantMcpClient`
// below therefore provisions a headless Agent.
//
// flair#756 (CIMD-only, DCR removed entirely): `grant`/`revoke`'s workflow
// gate used to require the local presence of a DCR gate token as proof
// `flair mcp enable` had run. That token — and `src/lib/dcr-client.ts`, the
// module that owned it — no longer exist: a CIMD-only instance legitimately
// has no such token, so presence-of-a-file was never the right proof. The
// gate is now a LIVE probe of the target instance's OAuth metadata endpoint
// (`selfVerifyMcpMetadata`, reused from `./lib/mcp-enable.js` — the exact
// same check `enable`'s own self-verify step and `flair mcp status` use),
// layered on top of Harper's own admin-pass boundary exactly as Sherlock's
// #719 verdict asked for, just pointed at a mechanism that actually proves
// the surface is live instead of a local artifact that can go stale or
// simply not exist.
//
// Local bookkeeping (the manifest below) is the ONLY place "named machine
// clients" are enumerable at all: CIMD is deliberately stateless (no
// server-side registration row exists to list — see MCPClientMetadata.ts's
// own header), so `flair mcp list` reads local state by construction, not
// by convenience. `flair mcp revoke`'s actual credential-kill IS server-side
// (the server's administrator command removes the backing Agent record),
// matching Sherlock's binding condition: local key files and the manifest
// entry go ONLY after the server confirmed the deletion, or answered 404 on
// the instance that publishes the entry's issuer. Any other answer keeps them.

export interface McpClientManifestEntry {
  name: string;
  /** Same as `name` today — the Agent id this machine client's identity is
   *  rooted in. Kept as a separate field so a future re-keying scheme
   *  doesn't have to renegotiate the manifest shape. */
  agentId: string;
  /** The CIMD URL: `${issuer}/MCPClientMetadata/${name}` — this IS the
   *  client_id an AS resolves for the client_credentials grant. */
  clientId: string;
  keyFile: string;
  pubKeyFile: string;
  /** The stored Agent row's public key, so a revoke can compare it when the
   *  public-key file is gone (2c-i R2). Entries written before this field was
   *  added do not carry it. */
  publicKey?: string;
  issuer: string;
  createdAt: string;
  status: "active";
}

/** Default manifest path: `~/.flair/mcp-clients.json`, sibling to
 *  admin-pass/config.yaml — independent of --keys-dir (a custom keys dir
 *  doesn't imply a custom manifest location, and vice versa). */
export function defaultMcpClientManifestPath(): string {
  return join(resolveHome(), ".flair", "mcp-clients.json");
}

/** Read the manifest; a missing file is "no clients granted yet", not an
 *  error. Malformed JSON is also treated as empty (defensive — a corrupt
 *  manifest must never crash `list`), never partially parsed. */
export function readMcpClientManifest(manifestPath: string): McpClientManifestEntry[] {
  if (!existsSync(manifestPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf-8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

let manifestComponentOwnerHook: ((path: string, st: Stats) => number | undefined) | undefined;

/** @internal Test hook to override a path component's numeric owner UID in `checkManifestDir`. */
export function setManifestComponentOwnerForTests(hook: ((path: string, st: Stats) => number | undefined) | undefined): void {
  manifestComponentOwnerHook = hook;
}

function manifestComponentOwner(path: string, st: Stats): number {
  return manifestComponentOwnerHook?.(path, st) ?? st.uid;
}

/** Links followed on one path before it is refused as a circle. */
const MAX_MANIFEST_DIR_LINKS = 32;

/**
 * Refuse a manifest directory that another local user could redirect, judged by
 * owner and mode bits (access control lists are not read). On POSIX this checks
 * every directory and symlink the system passes on the way, one component at a
 * time, the targets of links included: each must belong to the current user or
 * root, and a directory on the way may be writable by its group or others only
 * with the sticky bit. The manifest directory itself must belong to the current
 * user and not be writable by its group or others. A missing directory passes:
 * the writer creates it and checks again. A link to a missing directory is
 * refused.
 */
function checkManifestDir(manifestDir: string): void {
  if (process.platform === "win32") {
    try {
      const st = lstatSync(manifestDir);
      if (!st.isDirectory()) {
        throw new Error(`manifest directory ${manifestDir} is not a directory`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
    return;
  }

  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const isForeign = (ownerUid: number): boolean => uid !== undefined && ownerUid !== 0 && ownerUid !== uid;
  const checkOnTheWay = (dir: string): void => {
    const st = lstatSync(dir);
    if (!st.isDirectory()) {
      throw new Error(`manifest directory ${manifestDir} is not a directory (${dir})`);
    }
    const ownerUid = manifestComponentOwner(dir, st);
    if (isForeign(ownerUid)) {
      throw new Error(`manifest directory ${manifestDir} has ancestor ${dir} owned by uid ${ownerUid}`);
    }
    if (uid !== undefined && (st.mode & 0o022) !== 0 && (st.mode & 0o1000) === 0) {
      throw new Error(
        `manifest directory ${manifestDir} has group- or world-writable ancestor ${dir} without sticky bit; ` +
          "remove group and world write from it (chmod go-w), then retry",
      );
    }
  };

  const partsOf = (path: string): string[] => path.split(sep).filter((part) => part !== "" && part !== ".");
  const pending = partsOf(manifestDir.startsWith(sep) ? manifestDir : process.cwd() + sep + manifestDir);
  let writtenLeft = pending.length;
  let links = 0;
  // The last symlink on the path as written, for the message about its target.
  let link = "";
  // A path without links; every directory above it was checked.
  let current: string = sep;
  while (pending.length > 0) {
    checkOnTheWay(current);
    // `current` holds no link, so join resolves a `..` as the system does.
    const next = join(current, pending.shift() as string);
    const inLinkTarget = pending.length >= writtenLeft;
    if (!inLinkTarget) writtenLeft = pending.length;
    let st: Stats;
    try {
      st = lstatSync(next);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      if (!inLinkTarget) return;
      throw new Error(
        `manifest directory ${manifestDir}: symlink ${link} leads to ${next}, which does not exist; ` +
          "create that directory or correct the link, then retry",
      );
    }
    if (!st.isSymbolicLink()) {
      current = next;
      continue;
    }
    const ownerUid = manifestComponentOwner(next, st);
    if (isForeign(ownerUid)) {
      throw new Error(`manifest directory ${manifestDir} has symbolic-link component ${next} owned by uid ${ownerUid}`);
    }
    links += 1;
    if (links > MAX_MANIFEST_DIR_LINKS) {
      throw new Error(`manifest directory ${manifestDir} passes more than ${MAX_MANIFEST_DIR_LINKS} symlinks; correct the link ${next}, then retry`);
    }
    if (!inLinkTarget) link = next;
    const target = readlinkSync(next);
    if (target.startsWith(sep)) current = sep;
    pending.unshift(...partsOf(target));
  }

  const st = lstatSync(current);
  if (!st.isDirectory()) {
    throw new Error(`manifest directory ${manifestDir} is not a directory`);
  }
  if (uid !== undefined && manifestComponentOwner(current, st) !== uid) {
    throw new Error(`manifest directory ${manifestDir} is not owned by the current user`);
  }
  if (uid !== undefined && (st.mode & 0o022) !== 0) {
    throw new Error(
      `manifest directory ${manifestDir} is group- or world-writable; ` +
        "remove group and world write from it (chmod go-w), then retry",
    );
  }
}

/** Write the manifest, 0600 — it names every granted machine client's
 *  key-file path, which is operationally sensitive even though it carries
 *  no key material itself. */
function writeMcpClientManifest(
  manifestPath: string,
  entries: McpClientManifestEntry[],
  deps: McpManifestFileDeps & Pick<McpGrantDeps, "writeManifestData"> = {},
): void {
  const writeData = deps.writeManifestData ?? writeFileSync;
  const sync = deps.manifestFileOps?.fsyncSync ?? fsyncSync;
  const close = deps.manifestFileOps?.closeSync ?? closeSync;
  const rename = deps.manifestFileOps?.renameSync ?? renameSync;
  const directory = dirname(manifestPath);
  checkManifestDir(directory);
  if (directory !== ".") mkdirSync(directory, { recursive: true, mode: 0o700 });
  checkManifestDir(directory);
  const temp = `${manifestPath}.tmp-${deps.manifestTempSuffix?.() ?? randomBytes(16).toString("hex")}`;
  let fd: number | undefined;
  let created = false;
  try {
    fd = openSync(temp, "wx", 0o600);
    created = true;
    fchmodSync(fd, 0o600);
    writeData(fd, JSON.stringify(entries, null, 2) + "\n");
    sync(fd);
    const openFd = fd;
    fd = undefined;
    close(openFd);
    rename(temp, manifestPath);
  } catch (error) {
    if (fd !== undefined) {
      try { close(fd); } catch { /* preserve the write error */ }
    }
    if (created) {
      try { unlinkSync(temp); } catch { /* best effort */ }
    }
    throw error;
  }

  // The rename committed the manifest; a directory-sync error must not roll back the grant.
  let directoryFd: number | undefined;
  try {
    directoryFd = openSync(directory, "r");
    sync(directoryFd);
  } catch { /* directory sync is best effort */ }
  finally {
    if (directoryFd !== undefined) {
      try { close(directoryFd); } catch { /* best effort */ }
    }
  }
}

/** Machine-readable "ready-to-paste" MCP config block for `grant`'s output.
 *  Pure — no I/O — so it's independently unit-testable. Mirrors the
 *  `mcpServers` top-level key src/install/clients.ts's jsonSnippet already
 *  established as this codebase's paste-target convention, pointed at the
 *  Model-2 OAuth `/mcp` HTTP surface (not that stdio-bridge path).
 *
 *  The Authorization header CANNOT be a static, working value: a
 *  client_credentials access token is short-lived (default 300s TTL,
 *  server-side — see token.js's DEFAULT_CLIENT_CREDENTIALS_TTL) and this
 *  grant issues no refresh token by design. Printing a real-looking-but-
 *  dead token would be actively misleading, so the placeholder says exactly
 *  what to run instead — never a fabricated "it just works" static header.
 */
export function buildMcpGrantConfig(params: {
  name: string;
  resource: string;
  keyFile: string;
}): Record<string, unknown> {
  return {
    mcpServers: {
      [params.name]: {
        type: "http",
        url: params.resource,
        headers: {
          Authorization:
            `Bearer <mint before each session: ` +
            `flair mcp token --agent-id ${params.name} --json — copy .access_token here; ` +
            `expires in minutes, not a long-lived credential>`,
        },
      },
    },
    note:
      `Key material lives at ${params.keyFile} (0600, never printed). ` +
      `The Bearer token above is a placeholder — mint a fresh one with ` +
      `\`flair mcp token --agent-id ${params.name}\` at connection time.`,
  };
}

export class McpClientNameExistsError extends Error {
  constructor(name: string) {
    super(`Machine client '${name}' already exists — use \`flair mcp revoke ${name}\` first or pick a different name.`);
    this.name = "McpClientNameExistsError";
  }
}

export class McpClientAgentIdCollisionError extends Error {
  constructor(name: string) {
    super(
      `An agent named '${name}' already exists in Flair but is not an mcp-granted machine client ` +
        `— pick a different name (or \`flair agent remove ${name}\` first if that's intentional).`,
    );
    this.name = "McpClientAgentIdCollisionError";
  }
}

export class McpClientNotFoundError extends Error {
  constructor(name: string) {
    super(`No granted machine client named '${name}' (see \`flair mcp list\`).`);
    this.name = "McpClientNotFoundError";
  }
}

/** The instance selection the grant ran with. Recovery advice echoes it so a
 *  later command reaches the SAME instance, not whichever one the operator's
 *  default config resolves. The CLI proves that the HTTP/operations pair names
 *  one local instance, with or without `--port`, before it passes the ports on. */
export interface McpGrantTarget {
  /** The proven canonical HTTP port (the pair check's value, not the raw `--port` input). */
  port?: string;
  /** The operations port the grant used. */
  opsPort?: string;
  /** The operations URL the caller named, when it passed a URL instead of a port. */
  opsUrl?: string;
}

export interface McpGrantParams {
  name: string;
  keysDir: string;
  manifestPath: string;
  issuer: string;
  opsPortOrUrl: number | string;
  /** The served origin the administrator command is POSTed to. The library
   *  form (`opsPortOrUrl` as a URL) must pass it or the grant is refused. */
  httpUrl?: string;
  adminUser: string;
  adminPass: string;
  /** The instance the grant targets, for the recovery advice it may print. */
  target?: McpGrantTarget;
}

interface McpManifestFileDeps {
  /** Manifest filesystem wrappers (tests only). */
  manifestFileOps?: Partial<Pick<typeof import("node:fs"), "fsyncSync" | "closeSync" | "renameSync">>;
  /** Temp suffix generator (tests only). */
  manifestTempSuffix?: () => string;
}

export interface McpGrantDeps extends McpManifestFileDeps {
  fetchImpl?: typeof fetch;
  /** Manifest data writer (tests only). */
  writeManifestData?: (fd: number, data: string) => void;
  now?: () => string;
  /** Injectable Ed25519 keypair generator (tests only; defaults to tweetnacl). */
  generateKeyPair?: () => { publicKey: Uint8Array; secretKey: Uint8Array };
  unlinkKeyFile?: (path: string) => void;
  /** Injectable lstat for the pre-removal identity check (tests only). */
  lstatKeyFile?: (path: string) => Stats;
  /** Injectable public-key encoder (tests only). */
  b64url?: (bytes: Uint8Array) => string;
}

export interface McpGrantResult {
  entry: McpClientManifestEntry;
  config: Record<string, unknown>;
}

/** The recheck hint an unconfirmed grant prints: the same instance it targeted. */
function recoveryHint(httpUrl: string, opsUrl: string): RecoveryHint {
  const url = new URL(httpUrl);
  return url.protocol === "http:"
    ? { remote: false, target: new URL(opsUrl).port || "80" }
    : { remote: true, target: url.origin };
}

/** The instance a grant used, for the recovery advice: an operations URL in
 *  `opsPortOrUrl` decides it, otherwise the caller's explicit target, else the
 *  port carried by `opsPortOrUrl`. A URL's advice never names a conflicting
 *  local target. */
function grantAdviceTarget(params: McpGrantParams): McpGrantTarget | undefined {
  if (typeof params.opsPortOrUrl === "number") return params.target ?? { opsPort: String(params.opsPortOrUrl) };
  try {
    new URL(params.opsPortOrUrl);
    return { opsUrl: `${params.opsPortOrUrl.replace(/\/$/, "")}/` };
  } catch {
    return params.target;
  }
}

/**
 * The ONE rule for recovering an Agent row a failed grant may have written.
 * An uncertain error prints this grant's expected Agent id and publicKey on
 * both target paths. The local path adds the `flair agent remove` command,
 * which the advice permits only after the operator checks the row's id and
 * publicKey, because it also deletes the Agent's Memory and Soul rows, so a
 * row that belongs to another principal must not be removed.
 * The URL path names the URL and keeps the key files until the Agent row is
 * confirmed absent. The same text serves the unacknowledged-insert path and
 * the unacknowledged-delete path.
 */
function agentRowRemovalAdvice(params: {
  name: string;
  publicKey: string;
  privPath: string;
  pubPath: string;
  target?: McpGrantTarget;
}): string {
  const { name, publicKey, privPath, pubPath } = params;
  const port = params.target?.port;
  const opsPort = params.target?.opsPort;
  const opsUrl = params.target?.opsUrl;
  const removeFlags = `${port ? ` --port ${port}` : ""}${opsPort ? ` --ops-port ${opsPort}` : ""} --keep-keys`;
  const check = opsUrl
    ? `read the Agent row through this grant's operations endpoint ${opsUrl} (database 'flair', table 'Agent', id '${name}')`
    : port
      ? `check the Agent row with \`FLAIR_URL=http://127.0.0.1:${port}/ flair agent show ${name} --json\``
      : opsPort
        ? `read the Agent row through this grant's operations endpoint http://127.0.0.1:${opsPort}/ (database 'flair', table 'Agent', id '${name}')`
        : `read the Agent row the grant targeted`;
  if (opsUrl) {
    return (
      `${check}; this grant attempted to insert Agent id '${name}' and publicKey '${publicKey}'; ` +
      `keep this grant's key files at ${privPath} and ${pubPath} until the Agent row is confirmed absent`
    );
  }
  if (!port && !opsPort) {
    return `${check}; remove only this grant's key files at ${privPath} and ${pubPath}`;
  }
  return (
    `${check}, then remove it with \`flair agent remove ${name}${removeFlags}\` only if the row's id is '${name}' ` +
    `and its publicKey is '${publicKey}'; once the Agent row is gone, remove only this grant's key files at ${privPath} and ${pubPath}`
  );
}

function preflightMcpGrantKeyPaths(name: string, keysDir: string): { privPath: string; pubPath: string } {
  if (!isValidAgentId(name) || !/^[a-zA-Z0-9]/.test(name)) {
    throw new Error(`Invalid machine client name '${name}' — ${invalidAgentIdMessage(name)}; must start with a letter or digit.`);
  }
  const privPath = privKeyPath(name, keysDir);
  const pubPath = pubKeyPath(name, keysDir);
  // An occupied path may retain an existing mode and contents; refuse it
  // before key generation or network requests.
  const existingKeyPaths: string[] = [];
  for (const path of [privPath, pubPath]) {
    try {
      lstatSync(path);
      existingKeyPaths.push(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  if (existingKeyPaths.length > 0) {
    throw new Error(
      `Key file ${existingKeyPaths.join(", ")} already exists — remove it, or grant under another name.`,
    );
  }
  return { privPath, pubPath };
}

/**
 * Core, testable `flair mcp grant` orchestration — no process.exit, no
 * console output, so it's directly unit-testable with a mocked fetch and a
 * temp dir (same split as classifyKeysDir/applyKeyPrune above). Throws
 * typed errors; the CLI action below catches and formats them.
 */
export async function grantMcpClient(params: McpGrantParams, deps: McpGrantDeps = {}): Promise<McpGrantResult> {
  const { name, keysDir, manifestPath, issuer, opsPortOrUrl, httpUrl, adminUser, adminPass } = params;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => new Date().toISOString());
  const generateKeyPair = deps.generateKeyPair ?? (() => nacl.sign.keyPair());

  if (!isValidAgentId(name)) {
    throw new Error(`Invalid machine client name '${name}' — ${invalidAgentIdMessage(name)}.`);
  }
  // MCP client naming policy also requires a leading letter or digit.
  if (!/^[a-zA-Z0-9]/.test(name)) {
    throw new Error(
      `Invalid machine client name '${name}' — MCP client naming policy: must start with a letter or digit.`,
    );
  }

  checkManifestDir(dirname(manifestPath));

  const manifest = readMcpClientManifest(manifestPath);
  if (manifest.some((e) => e.name === name)) {
    throw new McpClientNameExistsError(name);
  }

  const { privPath, pubPath } = preflightMcpGrantKeyPaths(name, keysDir);

  // R5: the served origin is the administrator command's target. The library
  // form (a URL in `opsPortOrUrl`) must name it; otherwise refuse before any
  // key file or Agent write.
  if (httpUrl === undefined || httpUrl.length === 0) {
    throw new Error(
      `Refusing the grant of '${name}': the served HTTP origin is required to create its Agent row; ` +
        "nothing was written.",
    );
  }

  // R11: this read is kept for its message only. The insert decides whether the
  // id is free; a row created since this read is refused by the server.
  const opsUrl = typeof opsPortOrUrl === "number" ? `http://127.0.0.1:${opsPortOrUrl}/` : `${opsPortOrUrl.replace(/\/$/, "")}/`;
  const authHeader = `Basic ${Buffer.from(`${adminUser}:${adminPass}`).toString("base64")}`;
  let existingRes: Response;
  try {
    existingRes = await fetchImpl(opsUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: authHeader },
      body: JSON.stringify({
        operation: "search_by_value",
        database: "flair",
        table: "Agent",
        search_attribute: "id",
        search_value: name,
        get_attributes: ["id"],
      }),
    });
  } catch (lookupError) {
    const reason = lookupError instanceof Error ? lookupError.message : String(lookupError);
    throw new Error(
      `Could not check whether Agent '${name}' already exists: ${reason}; refusing the grant before any key or Agent record write.`,
      { cause: lookupError },
    );
  }
  if (!existingRes.ok) {
    const text = await existingRes.text().catch(() => "");
    throw new Error(
      `Could not check whether Agent '${name}' already exists (status ${existingRes.status}${text ? `: ${text}` : ""}); ` +
        `refusing the grant before any key or Agent record write.`,
    );
  }
  let existing: unknown;
  try {
    existing = await existingRes.json();
  } catch {
    throw new Error(
      `Could not check whether Agent '${name}' already exists (status ${existingRes.status}, unreadable lookup response); ` +
        `refusing the grant before any key or Agent record write.`,
    );
  }
  if (!Array.isArray(existing)) {
    throw new Error(
      `Could not check whether Agent '${name}' already exists (status ${existingRes.status}, non-list lookup response); ` +
        `refusing the grant before any key or Agent record write.`,
    );
  }
  if (existing.length > 0) {
    throw new McpClientAgentIdCollisionError(name);
  }

  // The server's preparation fixes the machine-client mode before any key is
  // generated. An older server gets the upgrade sentence, with no fallback.
  const target = { httpUrl, opsUrl, adminUser, adminPass };
  const prepared = await prepareAgentCreation(target, name, "mcpGrant");
  if (prepared.kind === "upgrade_required") {
    throw new Error(serverUpgradeRequiredText(httpUrl, "prepare", `create the machine client for ${showIssuerOrigin(issuer)} there`));
  }
  if (prepared.kind !== "prepared") {
    const observed = prepared.kind === "refused"
      ? `HTTP ${prepared.status} ${prepared.code}`
      : prepared.kind === "not_sent" ? (prepared.remedy ?? "the request was not sent") : prepared.observed;
    throw new Error(`The grant of '${name}' was not started (${observed}). Nothing was written.`);
  }

  ensureAgentKeysDir(keysDir);
  const kp = generateKeyPair();
  const seed = kp.secretKey.slice(0, 32);
  const pubKeyB64url = (deps.b64url ?? b64url)(kp.publicKey);

  const createdKeyFiles: Array<{ path: string; dev: number; ino: number }> = [];
  const trackKeyFile = (path: string, identity: KeyFileIdentity) => {
    createdKeyFiles.push({ path, dev: identity.dev, ino: identity.ino });
  };
  /** Paths the clean-up unlinked. A path that was already gone is not one of them. */
  const unlinkedKeyFiles = new Set<string>();
  // File identity decides eligibility at the check: a path is removed (by path)
  // only if, when checked, it still names the file this grant created.
  const cleanupCreatedKeyFiles = (): string[] => {
    const leftBehind: string[] = [];
    for (const created of createdKeyFiles) {
      let current: Stats;
      try {
        current = (deps.lstatKeyFile ?? (lstatSync as (path: string) => Stats))(created.path);
      } catch (statError) {
        const code = (statError as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") {
          leftBehind.push(`${created.path} (not removed: could not check it (${code ?? "lstat failed"}))`);
        }
        continue;
      }
      if (!current.isFile() || current.dev !== created.dev || current.ino !== created.ino) {
        leftBehind.push(`${created.path} (not removed: the path no longer names the file this grant created)`);
        continue;
      }
      try {
        (deps.unlinkKeyFile ?? unlinkSync)(created.path);
        unlinkedKeyFiles.add(created.path);
      } catch (cleanupError) {
        const code = (cleanupError as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") leftBehind.push(`${created.path} (not removed: ${code ?? "unlink failed"})`);
      }
    }
    return leftBehind;
  };
  const advice = agentRowRemovalAdvice({
    name,
    publicKey: pubKeyB64url,
    privPath,
    pubPath,
    target: grantAdviceTarget(params),
  });
  const removed = (): string => {
    const leftBehind = cleanupCreatedKeyFiles();
    return leftBehind.length === 0
      ? "its key files were removed"
      : `key file(s) were kept: ${leftBehind.join("; ")}`;
  };

  /** The private key's path as tracked, once that file was written. */
  let writtenPrivateKey: string | undefined;
  try {
    createAgentKeyFile(privPath, Buffer.from(seed), trackKeyFile);
    writtenPrivateKey = createdKeyFiles.at(-1)?.path;
    createAgentKeyFile(pubPath, Buffer.from(kp.publicKey), trackKeyFile);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The error says what failed; only some errors also say whether that file was
    // removed. Added here: every key file that was kept, or what became of the
    // private key written before the file that failed.
    const leftBehind = cleanupCreatedKeyFiles();
    const rest = leftBehind.length > 0
      ? `; key file(s) were kept: ${leftBehind.join("; ")}`
      : writtenPrivateKey === undefined
        ? ""
        : unlinkedKeyFiles.has(writtenPrivateKey)
          ? `; no key file is left at ${privPath}`
          : `; the private key written to ${privPath} is no longer there, and this grant did not remove it: ` +
            "if the keys directory was moved, look for the key there. No Agent was created with it";
    throw new Error(`${message}${rest}`, { cause: error });
  }

  const insert = await insertAgentViaAdminMutation(target, name, "mcpClient", pubKeyB64url);
  if (insert.kind === "refused") {
    // A listed refusal proves this command created no row.
    throw new Error(
      `The server at ${new URL(httpUrl).origin} refused to create Agent '${name}' (HTTP ${insert.status} ${insert.code}); ` +
        `this grant created no row and ${removed()}.`,
    );
  }
  if (insert.kind === "not_sent") {
    throw new Error(
      `The insert of Agent '${name}' was not sent (${insert.remedy ?? insert.refusal ?? "the request was not sent"}); ${removed()}.`,
    );
  }
  if (insert.kind === "unconfirmed") {
    throw new Error(
      `${insert.observed}; the insert of Agent '${name}' on ${new URL(httpUrl).origin} was sent but not acknowledged, so the outcome is unknown: ` +
        `the Agent row may or may not exist, and it may belong to another principal. No delete was sent and the key files were kept. ${advice}.` +
        (insert.observed === "HTTP 503 write_outcome_unknown"
          ? `\nInspect the principal's state, then recheck on the same worker: ${recheckCommandFor(name, recoveryHint(httpUrl, opsUrl), adminUser)}` +
            "\nIf the row is absent and fenced, inspect the outcome before restarting the worker."
          : ""),
    );
  }

  if (insert.kind !== "inserted") {
    throw new Error(
      `The create of Agent '${name}' answered an unexpected shape; no manifest entry was written and the key files were kept. ${advice}.`,
    );
  }

  const stored = insert.stored as Record<string, unknown>;
  const createdAt = typeof stored.createdAt === "string" && stored.createdAt.length > 0 ? stored.createdAt : now();
  const clientId = `${issuer.replace(/\/+$/, "")}/MCPClientMetadata/${name}`;
  const entry: McpClientManifestEntry = {
    name,
    agentId: name,
    clientId,
    keyFile: privPath,
    pubKeyFile: pubPath,
    publicKey: pubKeyB64url,
    issuer,
    createdAt,
    status: "active",
  };
  const resource = `${issuer.replace(/\/+$/, "")}/mcp`;
  const config = buildMcpGrantConfig({ name, resource, keyFile: privPath });

  try {
    writeMcpClientManifest(manifestPath, [...manifest, entry], deps);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The rollback binds to the version the insert returned; it never prepares,
    // because a prepare now could name a row someone else re-created.
    if (insert.version === null || insert.version === undefined) {
      throw new Error(
        `${message}; Agent '${name}' was created but no stored version could be read, so it was not deleted and ` +
          `its key files were kept. ${advice}.`,
        { cause: error },
      );
    }
    const removal = await removeAgentViaAdminMutation(target, name, insert.version);
    if (removal.kind === "deleted") {
      throw new Error(`${message}; the Agent '${name}' was deleted and ${removed()}.`, { cause: error });
    }
    if (removal.kind === "refused" && removal.status === 404) {
      throw new Error(`${message}; Agent '${name}' no longer exists; ${removed()}.`, { cause: error });
    }
    const observed = removal.kind === "refused"
      ? `HTTP ${removal.status} ${removal.code}`
      : removal.kind === "unconfirmed" ? removal.observed : "the request was not sent";
    const changed = removal.kind === "refused" && removal.code === "stored_row_changed"
      ? " the row changed after this grant created it, so it was not deleted."
      : "";
    throw new Error(
      `${message}; Agent '${name}' may exist on the server and its deletion was not acknowledged (${observed}), ` +
        `so the key files were kept and reconciliation is needed.${changed} ${advice}.`,
      { cause: error },
    );
  }
  return { entry, config };
}

export interface McpRevokeParams {
  name: string;
  manifestPath: string;
  opsPortOrUrl: number | string;
  /** The proven served origin of the target instance. */
  httpUrl: string;
  adminUser: string;
  adminPass: string;
  keepKeys?: boolean;
}

export interface McpRevokeDeps extends McpManifestFileDeps {
  fetchImpl?: typeof fetch;
  /** Manifest data writer (tests only). */
  writeManifestData?: (fd: number, data: string) => void;
}

export interface McpRevokeResult {
  entry: McpClientManifestEntry;
  /** `deleted`: the server confirmed the row's removal. `absent`: 404 on an
   *  instance that publishes this entry's issuer, so local cleanup finished. */
  outcome: "deleted" | "absent";
  /** False when neither the public key file nor the entry carried a key to compare. */
  keyCompared: boolean;
  /** Key files the cleanup could not delete; empty with `keepKeys`. */
  keyFilesLeft: string[];
}

/** An issuer's comparison form: a trailing slash does not tell two apart, a path does. */
function canonicalIssuer(value: string): string {
  try {
    return new URL(value).href.replace(/\/+$/, "");
  } catch {
    return value.replace(/\/+$/, "");
  }
}

/** The public key to compare, from the entry's key file, else its recorded key. */
function expectedPublicKeyFor(entry: McpClientManifestEntry): string | undefined {
  try {
    const bytes = readFileSync(entry.pubKeyFile);
    if (bytes.length === 32) return b64url(new Uint8Array(bytes));
  } catch {
    // Use the manifest's recorded key.
  }
  return entry.publicKey || undefined;
}

/** The issuer the proven local instance publishes in its own AS metadata, or null. A redirect is no answer. */
async function servedIssuerOf(fetchImpl: typeof fetch, httpUrl: string): Promise<string | null> {
  try {
    const res = await fetchImpl(`${httpUrl}/.well-known/oauth-authorization-server`, {
      headers: { Accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { issuer?: unknown };
    return typeof body?.issuer === "string" && body.issuer.length > 0 ? body.issuer : null;
  } catch {
    return null;
  }
}

/**
 * Core, testable `flair mcp revoke` orchestration. One `prepare` for `remove`,
 * then one version-bound `remove`; the key files go only after the server
 * confirms the deletion. A 404 finishes local cleanup only when the proven
 * target publishes this entry's issuer; every other failure keeps the
 * keys and the manifest entry.
 */
export async function revokeMcpClient(params: McpRevokeParams, deps: McpRevokeDeps = {}): Promise<McpRevokeResult> {
  const { name, manifestPath, opsPortOrUrl, httpUrl, adminUser, adminPass, keepKeys } = params;
  const fetchImpl = deps.fetchImpl ?? fetch;

  checkManifestDir(dirname(manifestPath));

  const manifest = readMcpClientManifest(manifestPath);
  const entry = manifest.find((e) => e.name === name);
  if (!entry) {
    throw new McpClientNotFoundError(name);
  }

  const opsUrl = typeof opsPortOrUrl === "number" ? `http://127.0.0.1:${opsPortOrUrl}/` : `${opsPortOrUrl.replace(/\/$/, "")}/`;
  const target = { httpUrl: httpUrl.replace(/\/+$/, ""), opsUrl, adminUser, adminPass };
  const origin = new URL(target.httpUrl).origin;
  const entryIssuer = canonicalIssuer(entry.issuer);
  const id = entry.agentId;
  const expectedPublicKey = expectedPublicKeyFor(entry);
  const again = `Run \`flair mcp revoke ${name}\` again with the same options.`;

  const finishLocalCleanup = (outcome: McpRevokeResult["outcome"]): McpRevokeResult => {
    const removedKeyPaths: string[] = [];
    const keyFilesLeft: string[] = [];
    if (!keepKeys) {
      for (const p of [entry.keyFile, entry.pubKeyFile]) {
        if (!p || !existsSync(p)) continue;
        try {
          unlinkSync(p);
          removedKeyPaths.push(p);
        } catch {
          keyFilesLeft.push(p);
        }
      }
    }
    try {
      writeMcpClientManifest(manifestPath, manifest.filter((e) => e.name !== name), deps);
    } catch (error) {
      const keyStatus = keepKeys
        ? "Local key files were kept (--keep-keys)."
        : (removedKeyPaths.length > 0
            ? `Removed local key files: ${removedKeyPaths.join(", ")}.`
            : "No local key files were removed.") +
          (keyFilesLeft.length > 0 ? ` Could not remove: ${keyFilesLeft.join(", ")}.` : "");
      const detail = error instanceof Error ? error.message : String(error);
      // The next run finds no row, so it finishes only where the issuer matches.
      const otherIssuer = outcome === "deleted"
        ? ` If that run cannot confirm ${entryIssuer} as this instance's issuer, remove the entry '${name}' from the manifest yourself.`
        : "";
      throw new Error(
        `Agent '${id}' ${outcome === "deleted" ? "was deleted" : "does not exist"} on ${origin}. ` +
          `Updating manifest ${manifestPath} failed (${detail}). ${keyStatus} ` +
          `The manifest still needs updating: correct that, then run \`flair mcp revoke ${name}\` again with the same options.${otherIssuer}`,
        { cause: error },
      );
    }
    return { entry, outcome, keyCompared: expectedPublicKey !== undefined, keyFilesLeft };
  };

  // A 404 finishes local cleanup only for the instance that publishes this
  // entry's issuer, read from the proven target's own metadata.
  const finishAsAbsent = async (): Promise<McpRevokeResult> => {
    const servedIssuer = await servedIssuerOf(fetchImpl, target.httpUrl);
    if (servedIssuer === null) {
      throw new Error(
        `Agent '${id}' was not found on ${origin}, but that instance did not answer with OAuth metadata that names an issuer, ` +
          `so this CLI cannot tell whether ${entryIssuer} is its own. The manifest entry and key files were kept. ` +
          `Revoke against the instance that granted it (${entryIssuer}).`,
      );
    }
    if (canonicalIssuer(servedIssuer) !== entryIssuer) {
      throw new Error(
        `Agent '${id}' was not found on ${origin}, but that instance publishes ${boundServerText(servedIssuer)} as its issuer, not ${entryIssuer}. ` +
          `The manifest entry and key files were kept. Revoke against the instance that granted it (${entryIssuer}).`,
      );
    }
    return finishLocalCleanup("absent");
  };

  /** A proven refusal of either request: it changed nothing. */
  const refusal = ({ status, code }: { status: number; code: string }): Error =>
    new Error(
      `Server-side revoke refused (HTTP ${status} ${code}). Nothing was deleted on the server or locally. ` +
        (status === 403 ? "This code refers to the calling administrator, not to this Agent. " : "") +
        `This request did not delete the row. ${again}`,
    );

  const prepared = await prepareAgentRemoval(target, id);
  if (prepared.kind === "upgrade_required") {
    throw new Error(
      `${serverUpgradeRequiredText(target.httpUrl, "prepare", "revoke the machine client there")} ` +
        "The client stays active there until the instance is upgraded and this revoke has run again; deleting its key files here only removes this copy. " +
        `Before the upgrade, \`flair principal disable --ops-port ${new URL(opsUrl).port} ${id}\` deactivates its Agent: the instance's /mcp surface then refuses ` +
        "the tool calls of a token whose subject is linked to that Agent. It does not withdraw the client's metadata document.",
    );
  }
  if (prepared.kind === "not_sent") {
    throw new Error(
      `The revoke of Agent '${id}' was not sent (${prepared.remedy ?? prepared.refusal ?? "the request was not sent"}); ` +
        "nothing was deleted on the server or locally.",
    );
  }
  if (prepared.kind === "refused") {
    if (prepared.code === "agent_not_found") return finishAsAbsent();
    throw refusal(prepared);
  }
  if (prepared.kind !== "prepared") {
    // An unconfirmed preparation changes nothing and sets no fence.
    throw new Error(
      `Could not confirm the revoke's preparation of Agent '${id}' (${prepared.observed}); nothing was deleted. ${again}`,
    );
  }

  const removal = await removeAgentViaAdminMutation(target, id, prepared.version, expectedPublicKey);
  if (removal.kind === "refused") {
    if (removal.code === "agent_not_found") return finishAsAbsent();
    if (removal.code !== "stored_row_changed") throw refusal(removal);
    // One code answers both a moved version and another public key.
    throw new Error(
      expectedPublicKey === undefined
        ? `The row changed while this command ran; nothing was deleted. ${again}`
        : `The row changed while this command ran, or it holds another public key than this client's (${expectedPublicKey}); nothing was deleted. ` +
          `${again} If it is refused again, compare the stored key with \`FLAIR_URL=${target.httpUrl}/ flair agent show ${id} --json\`: ` +
          "a row with another key is not the one this client was granted, or its key was replaced since.",
    );
  }
  if (removal.kind === "not_sent") {
    throw new Error(
      `The revoke request was not sent (${removal.remedy ?? removal.refusal ?? "the request was not sent"}); ` +
        "nothing was deleted on the server or locally.",
    );
  }
  if (removal.kind !== "deleted") {
    const recheck = removal.observed === "HTTP 503 write_outcome_unknown"
      ? `\nInspect the principal's state, then recheck on the same worker: ${recheckCommandFor(id, recoveryHint(target.httpUrl, opsUrl), adminUser)}\n` +
        "If the row is absent and fenced, inspect the outcome before restarting the worker."
      : "";
    throw new Error(
      `The revoke of Agent '${id}' could not be confirmed (${removal.observed}); the row may or may not exist. ` +
        `Key files and manifest entry were kept. Deleting this client's two key files at ${entry.keyFile} and ${entry.pubKeyFile} disables this copy; the Agent row is not removed by that. ${again}${recheck}`,
    );
  }

  return finishLocalCleanup("deleted");
}

// ─── flair mcp enable / disable / status ────────────────────────────────────

/** Simple y/N confirmation over readline — TTY-only, mirrors the existing
 *  restore-confirmation pattern (`flair snapshot restore`) above. */
async function confirmYesNo(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const { createInterface } = await import("node:readline");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer: string = await new Promise((res) =>
    rl.question(`${question} [y/N] `, (a) => { rl.close(); res(a); }),
  );
  return /^y(es)?$/i.test(answer.trim());
}

/** Plain-text readline prompt. Used
 *  for --idp-client-id/--idp-client-secret/--idp-subject when a flag is
 *  omitted and stdin is a TTY. */
async function promptText(question: string): Promise<string> {
  const { createInterface } = await import("node:readline");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer: string = await new Promise((res) =>
    rl.question(question, (a) => { rl.close(); res(a); }),
  );
  return answer.trim();
}

/**
 * flair#2113 review: the closing lines of a successful `flair mcp enable`.
 * They claim only what the run checked: the self-verify step's OAuth metadata
 * check (the /mcp route itself is not probed), and, when this run confirmed a
 * --cimd-allowed-hosts list (ensured it in config.yaml, writing the list only
 * if the file did not already hold that exact list, and read it back), whether
 * that list includes claude.ai. With no flag the command does not inspect
 * allowedHosts, so it says nothing about claude.ai.
 */
export function enableSuccessLines(result: EnableMcpResult): string[] {
  const lines = [
    `${render.icons.ok} ${render.wrap(render.c.bold, "The OAuth metadata check passed.")} The /mcp route itself was not probed.`,
  ];
  const claudeAiNote = claudeAiExcludedNote(result.cimdAllowedHosts);
  if (claudeAiNote) lines.push(`${render.icons.info} ${claudeAiNote}`);
  lines.push("", result.pasteBlock ?? "", "");
  return lines;
}

function printEnableSteps(result: EnableMcpResult): void {
  console.log(`\n${render.wrap(render.c.bold, "flair mcp enable")}${result.dryRun ? render.wrap(render.c.dim, " (dry run)") : ""}\n`);
  for (const s of result.steps) {
    console.log(`  ${s.ok ? render.icons.ok : render.icons.error} ${render.wrap(render.c.dim, s.step)}`);
    console.log(`     ${s.detail}`);
  }
  console.log("");
}

function printRefreshFlagSteps(result: RefreshMcpFlagResult): void {
  console.log(`\n${render.wrap(render.c.bold, "flair mcp enable --refresh-flag")}${result.dryRun ? render.wrap(render.c.dim, " (dry run)") : ""}\n`);
  for (const s of result.steps) {
    console.log(`  ${s.ok ? render.icons.ok : render.icons.error} ${render.wrap(render.c.dim, s.step)}`);
    console.log(`     ${s.detail}`);
  }
  console.log("");
  if (result.ok && !result.dryRun) {
    console.log(`${render.icons.ok} ${render.wrap(render.c.bold, "Encrypted FLAIR_MCP_OAUTH=true update accepted; secret processEnv marker, restart and discovery metadata checks passed.")} Confirm with \`flair mcp status\`.`);
    console.log("");
  }
}

export function register(program: Command): void {
  const mcp = program.command("mcp").description("MCP client-credentials agent-auth (RFC 7523 private_key_jwt)");

  mcp
    .command("token")
    .description(
      "Build + sign an RFC 7523 client_assertion and request an MCP client_credentials " +
        "access token. Caches the minted token (in-process) and reuses it until " +
        "near-expiry — use --force-refresh to mint unconditionally.",
    )
    .requiredOption("--agent-id <id>", "Agent id — becomes the client_id (iss/sub claims)")
    .option(
      "--client-id <url>",
      "Client ID Metadata Document URL for this agent (defaults to this instance's " +
        "MCPClientMetadata URL, derived from FLAIR_MCP_ISSUER/FLAIR_PUBLIC_URL)",
    )
    .option(
      "--token-endpoint <url>",
      "Token-endpoint URL — becomes the `aud` claim in token-endpoint mode (defaults to this instance's " +
        "own oauth token endpoint, same env vars)",
    )
    .option(
      "--assertion-audience <form>",
      'Audience form: "token-endpoint" (default — aud is the token-endpoint URL, header typ "JWT") ' +
        'or "issuer" (aud is the authorization server metadata document\'s issuer, header typ ' +
        '"client-authentication+jwt"). Uses FLAIR_MCP_CLIENT_ASSERTION_AUDIENCE when set; otherwise token-endpoint.',
    )
    .option(
      "--issuer <url>",
      "Authorization server origin whose metadata document supplies the `aud` for the " +
        '"issuer" audience form (defaults to this instance\'s issuer, same env vars)',
    )
    .option(
      "--resource <url>",
      "RFC 8707 resource indicator for the token request (defaults to this instance's canonical /mcp URI)",
    )
    .option("--keys-dir <dir>", "Directory to look for <agentId>.key (else FLAIR_KEY_DIR, ~/.flair/keys, ~/.tps/secrets/flair)")
    .option("--expires-in <seconds>", `Assertion exp - iat window, seconds (default + hard cap: ${MAX_ASSERTION_LIFETIME_SECONDS})`)
    .option("--dry-run", "Sign the assertion and print what would be sent, but do not call the token endpoint")
    .option("--force-refresh", "Mint a fresh token even if a cached, not-near-expiry one exists")
    .option("--json", "Print machine-readable JSON instead of a human summary")
    .action(async (opts) => {
      const agentId: string = opts.agentId;
      const envIssuer: string | undefined = defaultMcpIssuer();
      const issuerOrigin: string | undefined = opts.issuer ?? envIssuer;
      if (issuerOrigin !== undefined) {
        const refusal = issuerOriginRefusal(issuerOrigin);
        if (refusal) {
          console.error(`Error: ${refusal}`);
          process.exit(1);
        }
      }
      // The --client-id, --token-endpoint and --resource defaults are derived
      // from the environment issuer, so a non-origin environment value is
      // refused even when --issuer is given, unless all three options are
      // present. An empty value counts as present, as in the `??` defaults
      // below. When --issuer is absent, the environment issuer remains the
      // primary issuer checked above.
      if (
        envIssuer !== undefined &&
        (opts.clientId === undefined || opts.tokenEndpoint === undefined || opts.resource === undefined)
      ) {
        const refusal = issuerOriginRefusal(envIssuer);
        if (refusal) {
          console.error(`Error: ${refusal}`);
          process.exit(1);
        }
      }
      let keyPath: string | null;
      try {
        keyPath = resolveAgentKeyPath(agentId, opts.keysDir);
      } catch (err) {
        if (err instanceof AgentKeyPathRefusal) {
          console.error(`Error: ${err.message}`);
          process.exit(1);
        }
        throw err;
      }
      if (!keyPath) {
        console.error(
          `Error: no private key found for agent '${agentId}'. Checked --keys-dir, FLAIR_KEY_DIR, ` +
            `~/.flair/keys, and ~/.tps/secrets/flair.`,
        );
        process.exit(1);
      }

      const clientId: string | undefined = opts.clientId ?? defaultMcpClientId(agentId);
      if (!clientId) {
        console.error(
          "Error: --client-id is required (or set FLAIR_MCP_ISSUER/FLAIR_PUBLIC_URL to derive it from " +
            "this instance's MCPClientMetadata URL).",
        );
        process.exit(1);
      }

      const tokenEndpoint: string | undefined = opts.tokenEndpoint ?? defaultMcpTokenEndpoint();
      if (!tokenEndpoint) {
        console.error(
          "Error: --token-endpoint is required (or set FLAIR_MCP_ISSUER/FLAIR_PUBLIC_URL to derive " +
            "this instance's own oauth token endpoint).",
        );
        process.exit(1);
      }

      const resource: string | undefined = opts.resource ?? defaultMcpResource();
      const expiresIn = opts.expiresIn ? Number(opts.expiresIn) : undefined;

      let audienceForm: ClientAssertionAudienceForm;
      try {
        audienceForm = clientAssertionAudienceForm(opts.assertionAudience);
      } catch (err: any) {
        console.error(`Error: ${err?.message ?? err}`);
        process.exit(1);
      }
      let audience: ClientAssertionAudience;
      try {
        audience = await resolveClientAssertionAudience({
          form: audienceForm,
          tokenEndpoint,
          metadataUrl: issuerOrigin ? oauthMetadataUrl(issuerOrigin) : undefined,
        });
      } catch (err: any) {
        console.error(`Error: ${err?.message ?? err}`);
        process.exit(1);
      }

      let privateKey;
      try {
        privateKey = loadEd25519PrivateKeyFromFile(keyPath);
      } catch (err: any) {
        console.error(`Error: failed to load private key at ${keyPath}: ${err?.message ?? err}`);
        process.exit(1);
      }

      if (opts.dryRun) {
        const { assertion, claims } = signClientAssertion({
          clientId,
          tokenEndpoint,
          privateKey,
          expiresInSeconds: expiresIn,
          audience,
        });
        const form = buildTokenRequestForm({ clientId, assertion, resource });
        if (opts.json) {
          console.log(JSON.stringify({ assertion, claims, wouldSendForm: form, tokenEndpoint }, null, 2));
          return;
        }
        console.log(`client_assertion (RFC 7523, EdDSA):\n\n${assertion}\n`);
        console.log(`claims: iss=sub=${claims.iss}  aud=${claims.aud}  exp-iat=${claims.exp - claims.iat}s  jti=${claims.jti}`);
        console.log(
          `\n--dry-run: NOT sent. This assertion is the client_assertion value for:\n` +
            `  POST ${tokenEndpoint}\n  ${JSON.stringify(form, null, 2).split("\n").join("\n  ")}`,
        );
        return;
      }

      try {
        const token = await getMcpAccessToken({
          clientId,
          tokenEndpoint,
          privateKey,
          resource,
          expiresInSeconds: expiresIn,
          audience,
          forceRefresh: Boolean(opts.forceRefresh),
        });
        if (opts.json) {
          console.log(JSON.stringify(token, null, 2));
          return;
        }
        console.log(`access_token minted (${token.tokenType}, expires_in=${token.expiresIn}s):\n\n${token.accessToken}`);
        if (token.scope) console.log(`\nscope: ${token.scope}`);
      } catch (err: any) {
        if (err instanceof McpTokenRequestError) {
          console.error(`Error: token request failed (HTTP ${err.status}${err.error ? ` ${err.error}` : ""}): ${err.message}`);
        } else {
          console.error(`Error: token request failed: ${err?.message ?? err}`);
        }
        process.exit(1);
      }
    });

  addAdminPassOptions(
    mcp
      .command("grant <name>")
      .description(
        "Provision a named, individually-revocable machine client for the /mcp OAuth surface " +
          "(flair Agent + Ed25519 keypair; the existing CIMD path — see `flair mcp token` — makes it usable). " +
          "The Agent row is created through the server's administrator command, so the server must have it.",
      )
      .option("--issuer <url>", "Public origin for the CIMD client_id (defaults to FLAIR_MCP_ISSUER/FLAIR_PUBLIC_URL)")
      .option("--keys-dir <dir>", "Directory to write the new key pair into (else FLAIR_KEY_DIR, ~/.flair/keys)")
      .option("--manifest <path>", "Path to the local machine-client manifest (else ~/.flair/mcp-clients.json)"),
    "Admin password (or set FLAIR_ADMIN_PASS)",
  )
    .option("--admin-user <name>", "Admin username for Basic auth (env: FLAIR_ADMIN_USER; default: admin)")
    .option("--port <port>", "Harper HTTP port")
    .option("--ops-port <port>", "Harper operations API port")
    .option("--json", "Print machine-readable JSON instead of a human summary")
    .action(async (name: string, opts) => {
      const issuer: string | undefined = opts.issuer ?? defaultMcpIssuer();
      if (!issuer) {
        console.error(
          "Error: --issuer is required (or set FLAIR_MCP_ISSUER/FLAIR_PUBLIC_URL) — the CIMD client_id " +
            "must be a stable, publicly-resolvable URL.",
        );
        process.exit(1);
      }

      const grantIssuerRefusal = issuerOriginRefusal(issuer);
      if (grantIssuerRefusal) {
        console.error(`Error: ${grantIssuerRefusal}`);
        process.exit(1);
      }

      const keysDir: string = opts.keysDir ?? defaultKeysDir();
      try {
        preflightMcpGrantKeyPaths(name, keysDir);
      } catch (err: any) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }

      // Workflow gate: proof `flair mcp enable` has actually run against this
      // instance — a live probe of the OAuth metadata endpoint (flair#756;
      // replaces the old DCR-gate-token presence check, which a CIMD-only
      // instance legitimately can't satisfy).
      const gate = await selfVerifyMcpMetadata(issuer);
      if (!gate.ok) {
        console.error(`Error: the /mcp OAuth surface isn't answering at ${showIssuerOrigin(issuer)} (${gate.detail}). Run \`flair mcp enable\` first.`);
        process.exit(1);
      }

      const adminPass = resolveLocalAdminPass(opts.adminPass);
      if (!adminPass) {
        console.error(
          "Error: --admin-pass or FLAIR_ADMIN_PASS required for `flair mcp grant` (needed to insert into the Agent table). " +
            "Set FLAIR_ADMIN_PASS, or make sure ~/.flair/admin-pass exists (created by `flair init`).",
        );
        process.exit(1);
      }

      const manifestPath: string = opts.manifest ?? defaultMcpClientManifestPath();
      const adminUser = resolveAdminUser(opts.adminUser);
      const opsPort = resolveOpsPort(opts);
      // The administrator command needs the instance's served HTTP origin, so
      // prove the HTTP/operations pair names one local instance before any key
      // or Agent record write. With --port the proven port must equal it; the
      // proven port is echoed either way: an accepted noncanonical spelling
      // such as `8123.0` compares equal but is not a valid URL.
      const authorization = `Basic ${Buffer.from(`${adminUser}:${adminPass}`).toString("base64")}`;
      let pair: LocalInstancePairProof;
      try {
        pair = await proveLocalInstancePair(opsPort, authorization);
      } catch (err) {
        console.error(
          `Error: could not prove the instance's HTTP and operations pair on ${opsPort} ` +
            `(${err instanceof Error ? err.message : String(err)}); refusing the grant before any key or Agent record write.`,
        );
        process.exit(1);
      }
      if (pair.kind !== "proven") {
        console.error(
          `Error: could not prove the instance's HTTP and operations pair on ${opsPort} (${pair.detail}); ` +
            `refusing the grant before any key or Agent record write.` +
            (pair.remedy ? ` ${pair.remedy}` : ""),
        );
        process.exit(1);
      }
      if (opts.port !== undefined && pair.httpPort !== Number(opts.port)) {
        console.error(
          `Error: --port ${opts.port} and the operations endpoint on ${opsPort} do not name one instance ` +
            `(the operations endpoint records HTTP port ${pair.httpPort}); refusing the grant before any key or Agent record write.`,
        );
        process.exit(1);
      }
      const provenHttpPort = String(pair.httpPort);
      const httpUrl = `http://127.0.0.1:${pair.httpPort}/`;

      try {
        const { entry, config } = await grantMcpClient({
          name,
          keysDir,
          manifestPath,
          issuer,
          opsPortOrUrl: opsPort,
          httpUrl,
          adminUser,
          adminPass,
          target: {
            port: provenHttpPort,
            opsPort: String(opsPort),
          },
        });

        if (opts.json) {
          console.log(render.asJSON({ entry, config }));
          return;
        }

        console.log(`\n${render.wrap(render.c.bold, `✅ Machine client '${name}' granted`)}\n`);
        console.log(render.kv("client_id", entry.clientId));
        console.log(render.kv("key file", render.wrap(render.c.dim, entry.keyFile)));
        console.log(render.kv("issuer", entry.issuer));
        console.log(`\n${render.wrap(render.c.dim, "Ready-to-paste MCP config (references the key file, never inline key material):")}\n`);
        console.log(render.asJSON(config));
        console.log("");
      } catch (err: any) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }
    });

  addAdminPassOptions(
    mcp
      .command("revoke <name>")
      .description("Server-side revoke a granted machine client through the server's administrator command (removes its Agent record), then clean up locally.")
      .option("--manifest <path>", "Path to the local machine-client manifest (else ~/.flair/mcp-clients.json)"),
    "Admin password (or set FLAIR_ADMIN_PASS)",
  )
    .option("--admin-user <name>", "Admin username for Basic auth (env: FLAIR_ADMIN_USER; default: admin)")
    .option("--issuer <url>", "Public origin of the /mcp OAuth surface — used only for the enable-gate probe (defaults to FLAIR_MCP_ISSUER/FLAIR_PUBLIC_URL)")
    .option("--ops-port <port>", "Harper operations API port")
    .option("--port <port>", "Harper HTTP port")
    .option("--keep-keys", "Do not delete local key files after a successful server-side revoke")
    .action(async (name: string, opts) => {
      const issuer: string | undefined = opts.issuer ?? defaultMcpIssuer();
      if (!issuer) {
        console.error("Error: --issuer is required (or set FLAIR_MCP_ISSUER/FLAIR_PUBLIC_URL) to verify the /mcp OAuth surface before revoking.");
        process.exit(1);
      }

      const revokeIssuerRefusal = issuerOriginRefusal(issuer);
      if (revokeIssuerRefusal) {
        console.error(`Error: ${revokeIssuerRefusal}`);
        process.exit(1);
      }

      // Workflow gate — see the matching comment on `grant` above.
      const gate = await selfVerifyMcpMetadata(issuer);
      if (!gate.ok) {
        console.error(`Error: the /mcp OAuth surface isn't answering at ${showIssuerOrigin(issuer)} (${gate.detail}). Run \`flair mcp enable\` first.`);
        process.exit(1);
      }

      const adminPass = resolveLocalAdminPass(opts.adminPass);
      if (!adminPass) {
        console.error("Error: --admin-pass or FLAIR_ADMIN_PASS required for `flair mcp revoke`.");
        process.exit(1);
      }

      const manifestPath: string = opts.manifest ?? defaultMcpClientManifestPath();
      const adminUser = resolveAdminUser(opts.adminUser);
      // The administrator command needs the instance's served HTTP origin, so
      // prove the HTTP/operations pair names one local instance before the
      // first write.
      const authorization = `Basic ${Buffer.from(`${adminUser}:${adminPass}`).toString("base64")}`;
      let instance: { opsUrl: string; baseUrl: string };
      try {
        instance = await resolveLocalDeleteInstance(opts, resolveOpsPort, authorization);
      } catch (err: any) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }

      try {
        const result = await revokeMcpClient({
          name,
          manifestPath,
          opsPortOrUrl: Number(new URL(instance.opsUrl).port),
          httpUrl: instance.baseUrl,
          adminUser,
          adminPass,
          keepKeys: !!opts.keepKeys,
        });
        const { entry, keyFilesLeft } = result;
        const left = keyFilesLeft.length > 0 ? `could not remove ${keyFilesLeft.join(", ")}: delete them yourself` : "";
        if (result.outcome === "absent") {
          console.log(`Agent '${entry.agentId}' does not exist on ${instance.baseUrl}; nothing was deleted there. ${left ? `The manifest entry was removed; ${left}` : "Local cleanup finished"}.`);
        } else {
          const keys = opts.keepKeys ? "; local keys kept" : left ? `; ${left}` : " and local keys removed";
          console.log(`${render.icons.ok} Machine client '${name}' revoked (server-side Agent record deleted${keys}).`);
          console.log(`Memory and Soul rows stored under '${entry.agentId}' were not removed.`);
          if (!result.keyCompared) {
            console.log("The stored key could not be compared: neither the client's public key file nor its manifest entry held one.");
          }
        }
      } catch (err: any) {
        console.error(`${render.icons.error} ${err.message}`);
        process.exit(1);
      }
    });

  mcp
    .command("list")
    .description("List granted machine clients (name, client_id, status, created).")
    .option("--manifest <path>", "Path to the local machine-client manifest (else ~/.flair/mcp-clients.json)")
    .option("--json", "Emit raw JSON array (also: pipe + FLAIR_OUTPUT=json)")
    .action((opts) => {
      const manifestPath: string = opts.manifest ?? defaultMcpClientManifestPath();
      const entries = readMcpClientManifest(manifestPath);
      const mode = render.resolveOutputMode(opts);

      if (mode === "json") {
        console.log(render.asJSON(entries));
        return;
      }
      if (entries.length === 0) {
        console.log(`${render.icons.info} ${render.wrap(render.c.dim, "no machine clients granted (see `flair mcp grant <name>`)")}`);
        return;
      }
      console.log(`${render.wrap(render.c.bold, String(entries.length))} machine client(s)\n`);
      const cols: render.TableColumn[] = [
        { label: "name", key: "name", format: (v) => render.wrap(render.c.bold, String(v ?? "—")) },
        { label: "client_id", key: "clientId", format: (v) => render.wrap(render.c.dim, String(v ?? "—")) },
        { label: "status", key: "status", format: (v) => (v === "active" ? render.wrap(render.c.green, String(v)) : String(v ?? "—")) },
        { label: "created", key: "createdAt", format: (v) => render.relativeTime(v as string) },
      ];
      console.log(render.table(cols, entries as unknown as Array<Record<string, unknown>>));
    });

  addAdminPassOptions(
    mcp
      .command("enable")
      .description(
        "Enable the OAuth /mcp surface for claude.ai. " +
          "Rejects invalid issuer URLs, localhost/.localhost/.local hosts, " +
        "IPv4 0/8, 10/8, 127/8, 169.254/16, 172.16/12, 192.168/16 (also IPv4-mapped IPv6), " +
        "and IPv6 ::, ::1, fc00::/7, fe80::/10; no DNS lookup.",
    )
    .option("--instance <url>", "Canonical http(s) target origin, optionally followed by / (else FLAIR_URL)")
    .option("--issuer <url>", "Public origin claude.ai will use (else --instance)")
    .option("--idp-provider <name>", "Upstream IdP provider", "github")
    .option("--idp-client-id <id>", "IdP OAuth app client id (else prompted interactively)")
    .option("--idp-client-secret <secret>", "IdP OAuth app client secret (else prompted interactively — prefer the prompt; an inline flag leaks to shell history)")
    .option("--idp-subject <value>", "Your expected `sub`/login at the IdP (GitHub: your username; else prompted interactively)")
    .option("--principal <id>", "Principal (Agent) to map your IdP identity to — personal-shape default", "self")
    .option("--principal-kind <human|agent>", "Kind for a newly-created principal", "human")
    .option("--secrets-mechanism <fabric-env-secrets|env-file>", "Override the shape-aware secrets mechanism (else selected from --instance and --fabric)")
    .option("--secrets-path <path>", "Override the secrets staging file path")
    .option(
      "--cimd-allowed-hosts <hosts>",
      "Comma-separated lowercase hostnames to ensure as mcp.clientIdMetadataDocuments.allowedHosts in the config.yaml " +
        "this command edits on this machine (./config.yaml, else ~/.flair/config.yaml), written unless that file already holds " +
        "that exact list, then read back, before the restart. " +
        "Without --dry-run, refused unless a preflight match links the host and pid the target reports, a readable " +
        "process on this machine, and that file (by realpath); --dry-run skips the match and writes nothing. " +
        "Always refused with --fabric or a *.harperfabric.com instance. " +
        "Without it the list is not changed (shipped: claude.ai,claude.com)",
      ),
    "Admin password for the TARGET instance. Required explicitly for a remote target — FLAIR_ADMIN_PASS and ~/.flair/admin-pass are this machine's local credentials and are never sent to a remote instance",
  )
    .option("--admin-user <name>", "Admin username for Basic auth (env: FLAIR_ADMIN_USER; default: admin)")
    .option("--confirm-secrets-applied", "Confirm the staged secrets are already live on the target instance's environment (skips the interactive confirm)")
    .option("--fabric", "Use the Fabric branch and default to Fabric secrets staging; refused for a localhost, *.localhost, 127/8, ::1, ::ffff:127/8, 0.0.0.0 or :: target host")
    .option("--dry-run", "Preview enable or refresh without writing files or making remote calls. Skip live checks; refresh refuses an occupied explicit --secrets-path")
    .option("--refresh-flag", "One-shot migration (flair#2283): attempt the encrypted FLAIR_MCP_OAUTH=true push, check the secret row's processEnv marker, restart and check discovery metadata; when the update could not be pushed or confirmed, attempt a 0600 fallback file and exit non-zero. An occupied explicit path is refused before probing, including in dry run; an occupied default path is refused when fallback is needed. Uses a separate default filename; --secrets-path can select mcp enable's path. Does not re-run IdP intake or apply identity mapping or CIMD changes. Use it to correct FLAIR_MCP_OAUTH=1, which does not enable the component's MCP AS")
    .option("--json", "Print machine-readable JSON instead of a human summary")
    .action(async (opts) => {
      const instance: string | undefined = opts.instance ?? process.env.FLAIR_URL;
      if (!instance) {
        console.error("Error: --instance is required (or set FLAIR_URL) — `flair mcp enable` targets a specific instance.");
        process.exit(1);
      }

      const targetRefusal = targetOriginRefusal(instance) ?? fabricLoopbackRefusal(instance, Boolean(opts.fabric));
      if (targetRefusal) {
        console.error(`${render.icons.error} ${targetRefusal}`);
        process.exit(1);
      }

      const issuerRefusal = issuerOriginRefusal(opts.issuer ?? instance);
      if (issuerRefusal) {
        const refused: EnableMcpResult = {
          ok: false,
          dryRun: Boolean(opts.dryRun),
          refused: { message: issuerRefusal },
          steps: [{ step: "issuer-origin-check", ok: false, detail: issuerRefusal }],
          failedStep: "issuer-origin-check",
        };
        if (opts.json) console.log(render.asJSON(refused));
        else printEnableSteps(refused);
        process.exit(1);
      }

      const localCheck = checkLocalOriginRefusal(opts.issuer ?? instance);
      if (localCheck.refused) {
        console.error(`${render.icons.error} ${localCheck.message}`);
        process.exit(1);
      }

      // flair#2113: an invalid --cimd-allowed-hosts, or one for a Fabric
      // instance, is refused here, before anything is asked for. An explicit empty
      // value is refused too: it used to be dropped as if the flag were absent.
      const cimdFlag = cimdAllowedHostsFromFlag(opts.cimdAllowedHosts, instance, Boolean(opts.fabric));
      if (cimdFlag.error) {
        console.error(`${render.icons.error} ${cimdFlag.error}`);
        process.exit(1);
      }

      const dryRun = Boolean(opts.dryRun);
      const adminPass = dryRun ? (opts.adminPass ?? process.env.FLAIR_ADMIN_PASS ?? "") : resolveLocalAdminPass(opts.adminPass, /* isRemoteTarget */ true);
      if (!dryRun && !adminPass) {
        console.error(
          "Error: --admin-pass <pass> or --admin-pass-file <path> is required for a target instance " +
            "(the command authenticates to the target instance's operations API with it).\n" +
            "  FLAIR_ADMIN_PASS and ~/.flair/admin-pass are deliberately NOT used here: they are THIS machine's " +
            "local admin credentials, and sending them to another instance is how a local secret ends up on someone " +
            "else's Harper. Pass the target's own admin password explicitly.",
        );
        process.exit(1);
      }

      // flair#2283: refresh failures exit non-zero in both output modes.
      if (opts.refreshFlag) {
        const refreshed = await refreshMcpOAuthFlag(
          {
            instance,
            issuer: opts.issuer,
            adminUser: resolveAdminUser(opts.adminUser),
            adminPass,
            fabric: Boolean(opts.fabric),
            dryRun,
            secretsStagingPath: opts.secretsPath,
          },
          {},
        );
        if (opts.json) {
          console.log(render.asJSON(refreshed));
          if (!refreshed.ok) process.exit(1);
          return;
        }
        printRefreshFlagSteps(refreshed);
        if (!refreshed.ok) process.exit(1);
        return;
      }

      let idpClientId: string | undefined = opts.idpClientId;
      let idpClientSecret: string | undefined = opts.idpClientSecret;
      let idpSubject: string | undefined = opts.idpSubject;
      // flair#3452: an unsupported --principal-kind skips the IdP prompts; the
      // run then reaches enableMcp's own kind check (flair#2084) unless an
      // option check refuses it first, as on main. --refresh-flag runs return
      // above, as on main.
      if (!dryRun && process.stdin.isTTY && isAgentKindInput(opts.principalKind)) {
        if (!idpClientId) idpClientId = await promptText(`${opts.idpProvider} OAuth app client id: `);
        if (!idpClientSecret) idpClientSecret = await promptText(`${opts.idpProvider} OAuth app client secret: `);
        if (!idpSubject) idpSubject = await promptText(`Your expected ${opts.idpProvider} login/sub: `);
      }

      const secretsMechanism = opts.secretsMechanism as SecretsMechanism | undefined;
      if (secretsMechanism && secretsMechanism !== "fabric-env-secrets" && secretsMechanism !== "env-file") {
        console.error(`Error: --secrets-mechanism must be "fabric-env-secrets" or "env-file", got "${secretsMechanism}"`);
        process.exit(1);
      }

      const result = await enableMcp(
        {
          instance,
          issuer: opts.issuer,
          idpProvider: opts.idpProvider,
          idpClientId,
          idpClientSecret,
          idpSubject,
          principal: opts.principal,
          principalKind: opts.principalKind,
          adminUser: resolveAdminUser(opts.adminUser),
          adminPass,
          secretsMechanism,
          secretsStagingPath: opts.secretsPath,
          cimdAllowedHosts: cimdFlag.hosts,
          dryRun,
          confirmSecretsApplied: Boolean(opts.confirmSecretsApplied),
          fabric: Boolean(opts.fabric),
        },
        { confirmPrompt: dryRun ? undefined : confirmYesNo },
      );

      if (opts.json) {
        console.log(render.asJSON(result));
        if (!result.ok) process.exit(1);
        return;
      }

      printEnableSteps(result);
      if (result.refused) {
        process.exit(1);
      }
      if (!result.ok) {
        if (result.failedStep === "fabric-operator-deploy") {
          // flair#1136/#1152: on Fabric, `enable` never restarts the instance and
          // needs no config edit (config.yaml ships mcp.enabled as an env
          // reference). The operator addresses the cause the step reports (applying
          // the environment and restarting when it says so); a re-run then passes
          // this step once self-verify does (flair#2116).
          // The step's own detail above carries the specifics.
          console.error(
            `\n${render.icons.info} ${render.wrap(render.c.bold, "Fabric deployment detected.")}`,
          );
          console.error(
            `   The /mcp OAuth surface did not pass self-verify on the public origin yet; the step above says why`,
          );
          console.error(
            `   and what to do. Address that cause (restart the instance if its environment changed), then re-run`,
          );
          console.error(
            `   \`flair mcp enable\` with the same options plus --confirm-secrets-applied: that step checks again`,
          );
          console.error(`   and passes once self-verify does.\n`);
        } else {
          console.error(`${render.icons.error} enable failed at step "${result.failedStep}" — see detail above for the exact fix, then re-run \`flair mcp enable\` (earlier steps are idempotent and will be reused).`);
        }
        process.exit(1);
      }
      if (result.dryRun) {
        console.log(`${render.icons.info} ${render.wrap(render.c.dim, "dry-run: no remote calls were made.")}`);
        return;
      }

      for (const line of enableSuccessLines(result)) console.log(line);
    });

  addAdminPassOptions(
    mcp
      .command("disable")
      .description("Flag off + restart = byte-identical boot (Model-2 contract) — removes the /mcp OAuth surface.")
      .option("--instance <url>", "Flair instance to disable against (else FLAIR_URL)"),
    "Admin password for the target instance; use --admin-pass or --admin-pass-file",
    { adminPassFileHelp: "Read the target instance's admin password from an owner-only file (group and world permission bits are refused; an owner-only mode such as 0600 or 0400 is accepted)" },
  )
    .option("--admin-user <name>", "Admin username for Basic auth (env: FLAIR_ADMIN_USER; default: admin)")
    .option("--confirm-flag-off", "Confirm FLAIR_MCP_OAUTH is already unset on the target instance's environment (skips the interactive confirm)")
    .option("--json", "Print machine-readable JSON instead of a human summary")
    .action(async (opts) => {
      const instance: string | undefined = opts.instance ?? process.env.FLAIR_URL;
      if (!instance) {
        console.error("Error: --instance is required (or set FLAIR_URL).");
        process.exit(1);
      }
      const adminPass = resolveLocalAdminPass(opts.adminPass, /* isRemoteTarget */ true);
      if (!adminPass) {
        console.error("Error: --admin-pass <pass> or --admin-pass-file <path> is required for a target instance. Pass the target instance's admin password explicitly.");
        process.exit(1);
      }

      const result = await disableMcp(
        { instance, adminUser: resolveAdminUser(opts.adminUser), adminPass, confirmFlagOff: Boolean(opts.confirmFlagOff) },
        { confirmPrompt: confirmYesNo },
      );

      if (opts.json) {
        console.log(render.asJSON(result));
        if (!result.ok) process.exit(1);
        return;
      }
      console.log(`${result.ok ? render.icons.ok : render.icons.error} ${result.detail}`);
      if (!result.ok) process.exit(1);
    });

  mcp
    .command("status")
    .description("Surface the /mcp OAuth surface's live state: enabled? CIMD advertised? granted machine-client count.")
    .option("--instance <url>", "Remote flair instance to check (else FLAIR_URL)")
    .option("--manifest <path>", "Path to the local machine-client manifest (else ~/.flair/mcp-clients.json)")
    .option("--json", "Print machine-readable JSON instead of a human summary")
    .action(async (opts) => {
      const instance: string | undefined = opts.instance ?? process.env.FLAIR_URL;
      if (!instance) {
        console.error("Error: --instance is required (or set FLAIR_URL).");
        process.exit(1);
      }
      const manifestPath: string = opts.manifest ?? defaultMcpClientManifestPath();

      const result = await mcpStatus(
        { instance },
        { countMachineClients: () => readMcpClientManifest(manifestPath).length },
      );

      if (opts.json) {
        console.log(render.asJSON(result));
        return;
      }

      console.log(`\n${render.wrap(render.c.bold, "flair mcp status")}\n`);
      console.log(render.kv("instance", result.instance));
      console.log(render.kv("enabled", result.enabled ? render.wrap(render.c.green, "yes") : render.wrap(render.c.yellow, "no")));
      console.log(render.kv("metadata", result.detail));
      // flair#756: CIMD is the only supported client-registration path — this
      // reflects clientIdMetadataDocuments config presence on the target
      // instance, the only signal `status` can see without admin credentials.
      console.log(render.kv("CIMD", result.cimdSupported ? render.wrap(render.c.green, "advertised") : render.wrap(render.c.yellow, "not advertised")));
      console.log(render.kv("machine clients", String(result.machineClientCount ?? 0)));
      console.log("");
    });
}
