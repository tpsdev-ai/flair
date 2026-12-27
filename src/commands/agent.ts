/**
 * agent.ts — `flair agent` command group (flair#1630 / epic #1618).
 *
 * Extracted from src/cli.ts. Owns the `agent` commander registration
 * (`add`, `list`/`show`, `remove`, ...) and its action handlers, including
 * Ed25519 keypair generation in `agent add` and the interactive removal flow.
 *
 * `agent add` (flair#2126) looks up the id before it writes. A well-formed
 * existing row is refused — the stored public key is left unchanged — and
 * that message names `flair agent rotate-key` or `flair agent remove` first.
 * An unreadable row exits without that remedy. A new id is inserted, then
 * read back; `registered` is printed only when the stored public key matches
 * the key this command generated or reused and `name` is a string.
 *
 * Shared cli.ts-local helpers are injected via bindCli() so this module never
 * imports src/cli.ts (avoids the import cycle and keeps it inside the strict
 * tsconfig.check.src.json set).
 *
 * Compiled with the rest of src/ under tsconfig.check.src.json (strict).
 */
import { instanceOpsFetcher } from "../lib/instance-credential-send.js";
import { Command } from "commander";
import nacl from "tweetnacl";
import { existsSync, writeFileSync, unlinkSync, realpathSync, readdirSync } from "node:fs";
import { join, basename, isAbsolute, sep } from "node:path";
import * as render from "../render.js";
import {
  addAdminPassOptions,
  credentialsInHeader,
  defaultKeysDir,
  describeHttpFailure,
  envAdminPass,
  adminPassSource,
  resolveLocalAdminPass,
  resolveAdminUser,
  resolveKeyPath,
  authFetch,
  authFetchWithSentCredentials,
  type SentCredentials,
} from "../lib/auth-resolve.js";
import { decideCredentialDestination } from "../lib/guarded-instance-fetch.js";
import { rowOrNull } from "../lib/missing-row.js";
import { encodeRecordId } from "../lib/record-id-path.js";
import { resolveLocalDeleteInstance } from "../lib/local-delete-instance.js";
import {
  AgentKeyFileRefusal,
  createAgentKeyBackup,
  ensureAgentKeysDir,
  isAgentKeyRotationBackup,
  readAgentKeyForRotation,
  readOrCreateAgentKey,
  replaceAgentKeyFile,
  rotationBackupStamp,
  stageAgentKeyFile,
  type AgentKeyFileContents,
} from "../lib/agent-key-file.js";
import { acquireAgentRotationLock, agentRotationTestPause } from "../lib/agent-rotation-lock.js";
import { agentKeyPath, agentPubKeyPath } from "../lib/key-dir.js";
import { invalidAgentIdMessage, isValidAgentId } from "../lib/agent-id-rule.js";
import {
  insertAgentViaAdminMutation,
  prepareAgentCreation,
  prepareAgentRemoval,
  prepareAgentRotation,
  printCreationNotSent,
  printCreationUnconfirmed,
  printServerUpgradeRequired,
  principalCommandFor,
  recoveryHint,
  removeAgentViaAdminMutation,
  rotateAgentKey,
} from "../lib/agent-creation.js";
import {
  agentHomeEndpoint,
  resolveTargetInstanceId,
  runAgentHomeStamp,
  stampLeftoverLines,
} from "../lib/agent-home.js";
import { confirmedPurgeIds } from "../lib/memory-purge-response.js";
import { formatPeerReadError } from "../lib/peer-read-error.js";
import { escapeTerminalText } from "../lib/terminal-text.js";

export type AgentCli = {
  api: (method: string, path: string, body?: any, options?: any) => Promise<any>;
  b64url: (bytes: Uint8Array) => string;
  privKeyPath: (agentId: string, keysDir: string) => string;
  pubKeyPath: (agentId: string, keysDir: string) => string;
  shouldShowInlineSecretWarning: (
    optValue: string | undefined,
    fromEnv: boolean,
    secretFlagNames: Set<string>,
    flagName: string,
  ) => boolean;
  resolveHttpPort: (opts: { port?: string | number; dataDir?: string }, mode?: "address" | "create") => number;
  resolveOpsPort: (opts: { opsPort?: string | number; port?: string | number }) => number;
  resolveAgentHomeTarget: (opts: { port?: string | number; opsPort?: string | number; dataDir?: string }) => { httpPort: number; opsPort: number };
  resolveEffectiveOpsUrl: (opts: { target?: string; opsTarget?: string }) => string | undefined;
  agentRecordIsAdmin: (record: any) => boolean;
};

let cli: AgentCli;

/** Bind shared CLI helpers. cli.ts calls this immediately before register(program). */
export function bindCli(fns: AgentCli): void {
  cli = fns;
}

const api = (method: string, path: string, body?: any, options?: any): Promise<any> =>
  cli.api(method, path, body, options);
const b64url = (bytes: Uint8Array): string => cli.b64url(bytes);
const privKeyPath = (agentId: string, keysDir: string): string => cli.privKeyPath(agentId, keysDir);
const pubKeyPath = (agentId: string, keysDir: string): string => cli.pubKeyPath(agentId, keysDir);

/**
 * The id's key files in `keysDir`, one at a time: each is yielded right after
 * its canonical target was checked (flair#2479), so a caller that unlinks it
 * does so before the next one is checked. None for an id outside the agent-ID
 * rule.
 */
function* agentKeyFiles(agentId: string, keysDir: string): Generator<string> {
  if (!isValidAgentId(agentId)) return;
  let root: string;
  try {
    root = realpathSync(keysDir);
  } catch {
    return; // directory resolution failed
  }
  const keyName = basename(agentKeyPath(keysDir, agentId));
  for (const name of [keyName, basename(agentPubKeyPath(keysDir, agentId)), `${keyName}.bak`]) {
    let real: string;
    try {
      real = realpathSync(join(keysDir, name));
    } catch {
      continue; // candidate resolution failed
    }
    if (real !== join(root, name)) continue; // unexpected canonical target; skip
    yield real;
  }
  // Rotation retains timestamped backups and staged replacement keys.
  let backups: string[] = [];
  try {
    backups = readdirSync(keysDir).filter((name) =>
      isAgentKeyRotationBackup(name, keyName) ||
      (name.startsWith(`.${keyName}.tmp-`) && /^[0-9a-f]{16}$/.test(name.slice(`.${keyName}.tmp-`.length))),
    );
  } catch { /* keys directory resolution failed */ }
  for (const name of backups) {
    let real: string;
    try {
      real = realpathSync(join(keysDir, name));
    } catch {
      continue;
    }
    if (real !== join(root, name)) continue;
    yield real;
  }
}

/** Delete the id's key files. Return successful unlinks; invalid ids require manual cleanup. */
export function removeAgentKeyFiles(agentId: string, keysDir: string): { removed: string[]; manual: boolean } {
  if (!isValidAgentId(agentId)) return { removed: [], manual: true };
  const removed: string[] = [];
  for (const real of agentKeyFiles(agentId, keysDir)) {
    try { unlinkSync(real); removed.push(real); } catch { /* best effort */ }
  }
  return { removed, manual: false };
}
const shouldShowInlineSecretWarning = (
  optValue: string | undefined,
  fromEnv: boolean,
  secretFlagNames: Set<string>,
  flagName: string,
): boolean => cli.shouldShowInlineSecretWarning(optValue, fromEnv, secretFlagNames, flagName);
const resolveHttpPort = (opts: { port?: string | number; dataDir?: string }, mode?: "address" | "create"): number =>
  cli.resolveHttpPort(opts, mode);
const resolveOpsPort = (opts: { opsPort?: string | number; port?: string | number }): number =>
  cli.resolveOpsPort(opts);
const resolveAgentHomeTarget = (opts: { port?: string | number; opsPort?: string | number; dataDir?: string }): { httpPort: number; opsPort: number } =>
  cli.resolveAgentHomeTarget(opts);
const resolveEffectiveOpsUrl = (opts: { target?: string; opsTarget?: string }): string | undefined =>
  cli.resolveEffectiveOpsUrl(opts);
const agentRecordIsAdmin = (record: any): boolean => cli.agentRecordIsAdmin(record);

const INLINE_ADMIN_PASS_WARNING =
  "warning: --admin-pass passed inline. Use FLAIR_ADMIN_PASS without typing its value into a recorded " +
  "shell line (for example, read it from the admin-pass file).";

interface StoredAgent {
  id: string;
  name?: string;
  publicKey?: string;
}

/** Operations API URL with trailing slash. */
function opsApiUrl(opsPortOrUrl: number | string): string {
  return typeof opsPortOrUrl === "number"
    ? `http://127.0.0.1:${opsPortOrUrl}/`
    : `${opsPortOrUrl.replace(/\/$/, "")}/`;
}

type ParsedAgentRows =
  | { ok: true; row: StoredAgent | null }
  | { ok: false; reason: string };

/**
 * Parse an operations `search_by_value` body for one id.
 * `[]` is the only absence. One row with this id and a string `name` is that
 * agent even when `publicKey` is missing or empty: a missing public key is
 * still an existing row and fails the later success check. It is not a
 * missing row. Unreadable, and never treated as absence: a non-array, more
 * than one row, a non-object element, a missing or empty id, a different id,
 * a non-string `publicKey`, or a missing or non-string `name`.
 */
function parseAgentRows(body: unknown, id: string): ParsedAgentRows {
  if (!Array.isArray(body)) {
    return { ok: false, reason: "operations API returned an unexpected body." };
  }
  if (body.length === 0) return { ok: true, row: null };
  if (body.length !== 1) {
    return { ok: false, reason: `operations API returned ${body.length} rows for Agent '${id}'.` };
  }
  const row = body[0];
  if (!row || typeof row !== "object" || Array.isArray(row)) {
    return { ok: false, reason: "operations API returned a malformed Agent row." };
  }
  const rec = row as { id?: unknown; name?: unknown; publicKey?: unknown };
  if (typeof rec.id !== "string" || rec.id.length === 0) {
    return { ok: false, reason: "operations API returned a malformed Agent row." };
  }
  if (rec.id !== id) {
    return {
      ok: false,
      reason: `operations API returned Agent '${rec.id}' while looking up '${id}'.`,
    };
  }
  if (rec.publicKey !== undefined && typeof rec.publicKey !== "string") {
    return { ok: false, reason: "operations API returned a malformed Agent row." };
  }
  if (typeof rec.name !== "string") {
    return { ok: false, reason: "operations API returned an Agent row whose name is missing or not a string." };
  }
  const publicKey = typeof rec.publicKey === "string" && rec.publicKey.length > 0 ? rec.publicKey : undefined;
  return {
    ok: true,
    row: {
      id: rec.id,
      name: rec.name,
      ...(publicKey !== undefined ? { publicKey } : {}),
    },
  };
}

function agentAlreadyExistsMessage(id: string): string {
  return (
    `Error: Agent '${id}' already exists; its stored public key was left unchanged. ` +
    `Run \`flair agent rotate-key ${id}\` on the Flair host to replace the key, ` +
    `or \`flair agent remove ${id}\` first and then \`flair agent add ${id}\`. ` +
    `\`flair agent remove\` tries to delete that agent's Memory and Soul rows.`
  );
}

function agentKeyNotStoredMessage(id: string, stored: StoredAgent | null): string {
  let found: string;
  if (!stored) {
    found = `Reading the record back found no Agent row for '${id}'.`;
  } else if (typeof stored.publicKey !== "string" || stored.publicKey.length === 0) {
    found = `An Agent row for '${id}' was found, but it has no usable public key.`;
  } else {
    found = `The stored public key is '${stored.publicKey}', which is not the key generated or reused by this command.`;
  }
  return (
    `Error: Agent '${id}' was not stored with the public key generated or reused by this command. ${found} ` +
    `Run \`flair agent rotate-key ${id}\` on the Flair host to replace the key, ` +
    `or \`flair agent remove ${id}\` first and then \`flair agent add ${id}\`. ` +
    `\`flair agent remove\` tries to delete that agent's Memory and Soul rows.`
  );
}

/**
 * Read one Agent row by id through the operations API.
 * Exits on a failed body read, an empty body, non-JSON, a row whose id is
 * not the one searched, or a row that is unreadable: non-object, missing or
 * empty id, non-string `publicKey`, or missing or non-string `name`.
 * Those results are not "no such agent". A row with this id and a string
 * `name` is returned even when `publicKey` is missing or empty; that is an
 * existing row, and the add success check refuses it. Returns null only
 * when the body is a JSON `[]`.
 */
async function readStoredAgent(
  opsUrl: string,
  id: string,
  send: ReturnType<typeof instanceOpsFetcher>,
): Promise<StoredAgent | null> {
  let res: Response;
  try {
    res = await send(opsApiUrl(opsUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        operation: "search_by_value",
        database: "flair",
        table: "Agent",
        search_attribute: "id",
        search_value: id,
        get_attributes: ["id", "name", "publicKey"],
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Error: could not read Agent '${id}': ${message}`);
    process.exit(1);
  }
  let text: string;
  try {
    text = await res.text();
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Error: could not read Agent '${id}': ${message}`);
    process.exit(1);
  }
  if (!res.ok) {
    console.error(`Error: could not read Agent '${id}' (${res.status}): ${text}`);
    process.exit(1);
  }
  if (text.trim().length === 0) {
    console.error(`Error: could not read Agent '${id}': operations API returned an empty body.`);
    process.exit(1);
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    console.error(`Error: could not read Agent '${id}': operations API returned a body that is not JSON.`);
    process.exit(1);
  }
  const parsed = parseAgentRows(body, id);
  // `=== false`, not `!parsed.ok`: tsconfig.cli.json is not strict, and `!`
  // does not narrow this union there.
  if (parsed.ok === false) {
    console.error(`Error: could not read Agent '${id}': ${parsed.reason}`);
    process.exit(1);
  }
  return parsed.row;
}

type AgentPublicKeyReadback =
  | { ok: true; publicKey: string | undefined }
  | { ok: false; reason: string };

/**
 * Read the Agent row's stored public key after a rotation update without
 * exiting: a failed read is a rotation failure that keeps the staged key.
 */
async function readAgentPublicKeyAfterUpdate(
  opsPortOrUrl: number | string,
  id: string,
  adminUser: string,
  adminPass: string,
): Promise<AgentPublicKeyReadback> {
  const auth = Buffer.from(`${adminUser}:${adminPass}`).toString("base64");
  let res: Response;
  try {
    res = await fetch(opsApiUrl(opsPortOrUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Basic ${auth}` },
      body: JSON.stringify({
        operation: "search_by_value",
        database: "flair",
        table: "Agent",
        search_attribute: "id",
        search_value: id,
        get_attributes: ["id", "publicKey"],
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `the read request failed (${message})` };
  }
  let text: string;
  try {
    text = await res.text();
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `the read response could not be read (${message})` };
  }
  if (!res.ok) return { ok: false, reason: `the read returned ${res.status}` };
  if (text.trim().length === 0) return { ok: false, reason: "the read returned an empty body" };
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, reason: "the read returned a body that is not JSON" };
  }
  if (!Array.isArray(body)) return { ok: false, reason: "the read returned an unexpected body" };
  if (body.length === 0) return { ok: false, reason: "the read found no Agent row" };
  if (body.length !== 1) return { ok: false, reason: `the read returned ${body.length} rows` };
  const row = body[0] as { id?: unknown; publicKey?: unknown } | null;
  if (!row || typeof row !== "object" || Array.isArray(row)) {
    return { ok: false, reason: "the read returned a malformed Agent row" };
  }
  if (typeof row.id !== "string") return { ok: false, reason: "the read returned a non-string Agent id" };
  if (row.id !== id) return { ok: false, reason: `the read returned Agent '${row.id}' while looking up '${id}'` };
  if (typeof row.publicKey !== "string" || row.publicKey.length === 0) {
    return { ok: false, reason: "the read returned no public key" };
  }
  return { ok: true, publicKey: row.publicKey };
}

function quotePosixPath(path: string): string {
  return "'" + path.replace(/'/g, "'\\''") + "'";
}

/** Both kept-key messages: the state of the current key and its backup, and the staged file. */
function rotationKeptFiles(currentPath: string, stagedPath: string, backupPath: string | undefined): string {
  const keyState = backupPath
    ? `The current private key ${currentPath} is unchanged. The old key backup is ${backupPath}.`
    : `No key existed at ${currentPath} before this rotation, so this run made no backup.`;
  return `${keyState} The new private key is kept at ${stagedPath}.`;
}

/** A kept staged key when Flair may hold the new public key: an unconfirmed
 *  outcome (a lost answer included), a failed read-back or a failed rename.
 *
 *  What another stored key means depends on `confirmed`. After an unconfirmed
 *  outcome it does not prove that this rotation was refused: its request can
 *  still be on its way. It is bound to the row version it was prepared with, so
 *  a completed later rotation ends it; only then may the staged file go. After
 *  an update the server confirmed, another key is a later change's: the staged
 *  file may go at once, and rotating again would replace the key that change
 *  stored. `agent show` takes no credential or port options, so the text names the
 *  environment it needs, and never the password.
 *
 *  Every command stands alone on its own line in both kept-key messages, so a
 *  copied line holds the command and no punctuation of the sentence around it. */
function rotationStagedKeyMessage(
  id: string,
  server: { httpPort: number; opsPort: number; adminUser: string },
  publicKey: string,
  stagedPath: string,
  currentPath: string,
  backupPath: string | undefined,
  detail: string,
  confirmed: boolean,
): string {
  const otherKey = confirmed
    ? "a later change has replaced the new one, so delete the staged file:"
    : `keep the staged file until a later rotation of '${id}' has completed, because this one can still take effect until then. If none has, rotate again. Then delete the staged file:`;
  return (
    `Error: ${detail} Flair may now hold the new public key for '${id}'. ` +
    `${rotationKeptFiles(currentPath, stagedPath, backupPath)} ` +
    `Set FLAIR_ADMIN_USER to '${server.adminUser}' and FLAIR_ADMIN_PASS to its password, and unset FLAIR_TOKEN. ` +
    `Then, while no other rotation of '${id}' runs, read the stored public key from the server this rotation used:\n` +
    `  FLAIR_URL=http://127.0.0.1:${server.httpPort}/ FLAIR_OPS_TARGET=http://127.0.0.1:${server.opsPort}/ flair agent show -- ${id}\n` +
    `If it is ${publicKey}, move the new private key into place:\n` +
    `  mv -- ${quotePosixPath(stagedPath)} ${quotePosixPath(currentPath)}\n` +
    `  chmod -- 600 ${quotePosixPath(currentPath)}\n` +
    `If it is another key, ${otherKey}\n` +
    `  rm -- ${quotePosixPath(stagedPath)}`
  );
}

/** A kept staged key after a refusal, or after a request stopped before it was
 *  sent: Flair does not hold the new public key. */
function rotationKeptKeyMessage(
  stagedPath: string,
  currentPath: string,
  backupPath: string | undefined,
  detail: string,
): string {
  return (
    `Error: ${detail}. ${rotationKeptFiles(currentPath, stagedPath, backupPath)} ` +
    `Flair did not take the new public key, so delete the staged file:\n` +
    `  rm -- ${quotePosixPath(stagedPath)}`
  );
}

/** A failure after the rename: the private key on disk is the new one. */
function rotationReplacedKeyMessage(currentPath: string, detail: string, backupPath: string | undefined): string {
  const backup = backupPath
    ? `The old key backup is ${backupPath}.`
    : "No key existed before this rotation, so this run made no backup.";
  return `Error: ${detail} The private key at ${currentPath} was already replaced. ${backup}`;
}

/**
 * What a removal means on a paired instance (flair#3489), printed before it; ""
 * when no instance is paired. Every peer that is not revoked counts, whatever role
 * its row names: the server takes a sync from each of them. `disable` is the
 * command that keeps the id out; "" when no Agent row is stored to disable.
 */
async function pairedInstancesNotice(readPeers: () => Promise<any>, disable: string): Promise<string> {
  let paired: string[];
  try {
    const peers = (await readPeers())?.peers;
    if (!Array.isArray(peers)) throw new Error("the answer holds no list of peers");
    paired = peers.filter((peer: any) => peer?.status !== "revoked")
      .map((peer: any) => escapeTerminalText(String(peer?.id || "an instance without an id")));
  } catch (err) {
    return `Note: the paired instances could not be read (${formatPeerReadError(err)}). A paired instance that still has the agent can create it here again` +
      (disable ? `; if the agent must not sign in here again, use \`${disable}\` instead.` : ".");
  }
  if (paired.length === 0) return "";
  return [
    `Note: this instance is paired with ${paired.join(", ")}. The removal applies to this instance only.`,
    "   A paired instance that still has the agent and syncs to this one can create it here again:",
    "   when the agent's record changes there, or when that sync starts again from an older point.",
    ...(disable ? [`   If the agent must not sign in here again, use \`${disable}\` instead.`] : []),
    "   To remove it for good, remove it on every paired instance too, first on those that sync to this one.",
  ].join("\n");
}

/** Register the `flair agent` command group (flair#1630). */
export function register(program: Command): void {
  // ─── flair agent ─────────────────────────────────────────────────────────────

  const agent = program.command("agent").description("Manage Flair agents");

  addAdminPassOptions(
    agent
      .command("add <id>")
      .description("Register a new agent. Refuses an id whose Agent record already exists")
      .option("--name <name>", "Display name (defaults to id)")
      .option("--port <port>", "Harper HTTP port"),
    "Admin password for registration",
    {
      adminPassFileHelp:
        "Read the admin password from a file (owner-only permissions enforced). Preferred over inline --admin-pass — keeps the secret out of ps and shell history; works for remote targets too (an explicit flag is operator intent).",
    },
  )
    .option("--admin-user <name>", "Admin username for Basic auth (env: FLAIR_ADMIN_USER; default: admin)")
    .option("--keys-dir <dir>", "Directory for Ed25519 keys")
    .option("--ops-port <port>", "Harper operations API port")
    .option("--target <url>", "Remote Flair REST URL; derives ops URL (HTTPS no port/:443 → Fabric ops :9925; HTTP no port/:80 → :19925; other ports 2–65535 → port-1; port 1 refused; env: FLAIR_TARGET)")
    .option("--ops-target <url>", "Override the preflight ops URL for --target or FLAIR_TARGET (env: FLAIR_OPS_TARGET)")
    .action(async (id: string, opts) => {
      // flair#2359 — the ONE agent-ID rule, before any key file is written or
      // any insert is attempted. Refuse a non-matching id by name.
      if (!isValidAgentId(id)) {
        console.error(`Error: ${invalidAgentIdMessage(id)}`);
        process.exit(1);
      }
      const keysDir: string = opts.keysDir ?? defaultKeysDir();
      const adminUser = resolveAdminUser(opts.adminUser);
      const served = opts.target || process.env.FLAIR_TARGET;
      let httpUrl: string;
      let seedOpsTarget: string | number;
      try {
        const remoteOps = resolveEffectiveOpsUrl({ target: served, opsTarget: opts.opsTarget });
        if (remoteOps !== undefined) {
          httpUrl = !served ? "" : served.includes("://") ? served : `https://${served}`;
          seedOpsTarget = remoteOps;
        } else {
          // Keep the local port defaults while rejecting a split configured pair.
          const pair = resolveAgentHomeTarget({ port: resolveHttpPort(opts), opsPort: resolveOpsPort(opts) });
          httpUrl = `http://127.0.0.1:${pair.httpPort}`;
          seedOpsTarget = pair.opsPort;
        }
      } catch (err) {
        console.error(served ? "Error: invalid agent creation target." : `Error: ${(err as Error).message}`);
        process.exitCode = 1;
        return;
      }
      const isRemoteTarget = typeof seedOpsTarget === "string";

      // flair#1259 / #1910 — the pair is resolved by addAdminPassOptions' preAction
      // hook, before this action runs. This does NOT weaken the #1085 remote guard
      // below: an explicit flag naming a file IS operator intent toward this
      // target, exactly like an explicit inline --admin-pass — what the guard
      // blocks is the AMBIENT env/local-file fallbacks silently traveling to a
      // third-party host.
      //
      // #590 — local convenience fallback: FLAIR_ADMIN_PASS env, then the secure
      // ~/.flair/admin-pass file `flair init` already writes (mode 0600). Never
      // applied for a remote target — see resolveLocalAdminPass.
      let adminPass: string | undefined;
      try {
        adminPass = resolveLocalAdminPass(opts.adminPass, isRemoteTarget);
      } catch (err: any) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }

      if (!adminPass) {
        if (isRemoteTarget) {
          console.error(
            "Error: --admin-pass <pass> or --admin-pass-file <path> is required for agent add when targeting " +
            "a remote instance (--target/--ops-target) — the local ~/.flair/admin-pass and FLAIR_ADMIN_PASS " +
            "fallbacks are never used for remote targets. Prefer --admin-pass-file: it keeps the secret out of ps."
          );
        } else {
          console.error(
            "Error: --admin-pass <pass> or --admin-pass-file <path> is required for agent add (needed to insert " +
            "into Agent table). Set FLAIR_ADMIN_PASS, or make sure ~/.flair/admin-pass exists (created by `flair init`)."
          );
        }
        process.exit(1);
      }

      if (!httpUrl) {
        console.error("Error: --ops-target alone cannot create an agent. Supply --target or FLAIR_TARGET.");
        process.exitCode = 1;
        return;
      }
      const creationTarget = {
        httpUrl,
        opsUrl: typeof seedOpsTarget === "number" ? `http://127.0.0.1:${seedOpsTarget}/` : seedOpsTarget,
        adminUser,
        adminPass,
      };
      if (decideCredentialDestination(adminPassSource(adminPass), creationTarget).kind === "refused") {
        console.error("Error: unsupported served and operations endpoints for agent creation.");
        process.exitCode = 1;
        return;
      }
      if (new URL(httpUrl).pathname !== "/") {
        console.error("Error: agent add requires a served origin without a path prefix.");
        process.exitCode = 1;
        return;
      }
      // Harper can skip duplicate inserts. Refuse an existing id before key
      // handling and verify the server's committed key for a later race.
      const send = instanceOpsFetcher(creationTarget, {
        scheme: "basic", user: adminUser, secret: adminPass, source: adminPassSource(adminPass),
      });
      const existing = await readStoredAgent(creationTarget.opsUrl, id, send);
      if (existing) {
        console.error(agentAlreadyExistsMessage(id));
        process.exit(1);
      }

      // Freeze the prepared mode before generating a key.
      const prepared = await prepareAgentCreation(creationTarget, id, "agentAdd");
      if (prepared.kind === "not_sent") return printCreationNotSent("preparation", prepared.remedy);
      if (prepared.kind === "upgrade_required") {
        printServerUpgradeRequired(creationTarget.httpUrl, "prepare");
        process.exitCode = 1;
        return;
      }
      if (prepared.kind === "refused") {
        console.error(`Error: the server refused to prepare agent '${id}' for creation (HTTP ${prepared.status} ${prepared.code}); no key or row was written.`);
        process.exitCode = 1;
        return;
      }
      if (prepared.kind !== "prepared" || (prepared.mode !== "bootstrap" && prepared.mode !== "ordinary")) {
        printCreationUnconfirmed("the preparation read", id, creationTarget,
          prepared.kind === "unconfirmed" ? prepared.observed : "unexpected mode");
        return;
      }
      const createMode = prepared.mode;

      const privPath = privKeyPath(id, keysDir);
      const pubPath = pubKeyPath(id, keysDir);
      let pubKeyB64url: string;

      let keyFile: AgentKeyFileContents;
      try {
        ensureAgentKeysDir(keysDir);
        keyFile = readOrCreateAgentKey(privPath, () => {
          const kp = nacl.sign.keyPair();
          return Buffer.from(kp.secretKey.slice(0, 32));
        });
      } catch (err: unknown) {
        console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      }
      const kp = nacl.sign.keyPair.fromSeed(new Uint8Array(keyFile.bytes));
      pubKeyB64url = b64url(kp.publicKey);
      if (keyFile.created) {
        writeFileSync(pubPath, Buffer.from(kp.publicKey));
        console.log(`Keypair written: ${privPath}`);
      } else {
        console.log(`Reusing existing key: ${privPath}`);
      }

      const created = await insertAgentViaAdminMutation(creationTarget, id, createMode, pubKeyB64url);
      if (created.kind === "not_sent") {
        printCreationNotSent("creation", created.remedy);
        console.error(`   Private key: ${privPath}`);
        return;
      }
      if (created.kind === "refused") {
        console.error(
          `Error: the server refused to create agent '${id}' (HTTP ${created.status} ${created.code}); no row was written. ` +
            `The key this run generated or reused stays at ${privPath}.`,
        );
        process.exitCode = 1;
        return;
      }
      if (created.kind !== "inserted") {
        printCreationUnconfirmed(
          "the agent creation",
          id,
          creationTarget,
          created.kind === "unconfirmed" ? created.observed : "unexpected effect",
        );
        console.error(`   Private key: ${privPath}`);
        return;
      }
      const stored: StoredAgent = { id, name: created.stored.name as string, publicKey: created.stored.publicKey as string };
      if (stored.publicKey !== pubKeyB64url || typeof stored.name !== "string") {
        console.error(agentKeyNotStoredMessage(id, stored));
        process.exit(1);
      }
      console.log(
        typeof seedOpsTarget === "string"
          ? `✅ Agent '${id}' (${stored.name}) registered (ops: ${seedOpsTarget})`
          : `✅ Agent '${id}' (${stored.name}) registered`,
      );
      console.log(`   Private key: ${privPath}`);
      console.log(`   Public key:  ${stored.publicKey}`);
      // flair#1280 — connector legibility at provisioning time: an OAuth /mcp
      // connector resolves its own token subject to an Agent via
      // Credential(kind:idp), NOT via this key, and the two identities are
      // DISTINCT unless linked. One line here saves the "my connector memory is
      // empty" discovery later.
      console.log(
        `   Note: an OAuth /mcp connector maps its own IdP subject to an Agent (distinct from '${id}' by default).\n` +
          `   To point a connector at '${id}': flair mcp enable --principal ${id} --idp-subject <your-idp-login>`,
      );
    });

  addAdminPassOptions(agent.command("list").description("List all agents"), "Admin password (or set FLAIR_ADMIN_PASS env)")
    .option("--admin-user <name>", "Admin username for Basic auth (env: FLAIR_ADMIN_USER; default: admin)")
    .option("--agent <id>", "Agent ID to authenticate as via Ed25519 (or FLAIR_AGENT_ID env) when no admin pass")
    .option("--keys-dir <dir>", "Directory holding the agent's Ed25519 key")
    .option("--port <port>", "Harper HTTP port")
    .option("--json", "Emit raw JSON array (also: pipe + FLAIR_OUTPUT=json)")
    .action(async (opts) => {
      const port = resolveHttpPort(opts);
      if (shouldShowInlineSecretWarning(opts.inlineAdminPass, false, new Set(["--admin-pass"]), "--admin-pass")) {
        console.error(INLINE_ADMIN_PASS_WARNING);
      }
      const adminPass: string = opts.adminPass ?? envAdminPass() ?? "";
      const mode = render.resolveOutputMode(opts);
      let agents: any[];
      if (adminPass) {
        const opsPort = resolveOpsPort(opts);
        const auth = Buffer.from(`${resolveAdminUser(opts.adminUser)}:${adminPass}`).toString("base64");
        // List every Agent without null-scanning the primary key. A
        // `starts_with ""` on `id` makes Harper search the index for nulls, which
        // the bundled Harper (5.0.21) rejects with "id is not indexed for nulls".
        // Use `createdAt > 1970-01-01` as the total "select all" predicate: every
        // Agent row has a non-null createdAt (schema: createdAt: String!), and its
        // index is built — same pattern as the `flair reembed` Memory scan. (#500)
        const res = await fetch(`http://127.0.0.1:${opsPort}/`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Basic ${auth}` },
          body: JSON.stringify({ operation: "search_by_conditions", schema: "flair", table: "Agent", operator: "and", conditions: [{ search_attribute: "createdAt", search_type: "greater_than", search_value: "1970-01-01" }], get_attributes: ["id", "name", "createdAt"] }),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          const sent = credentialsInHeader(`Basic ${auth}`);
          console.error(`${render.icons.error} ${describeHttpFailure(res.status, text, sent.values, sent.withhold)}`);
          process.exit(1);
        }
        agents = await res.json() as any[];
      } else {
        // No admin pass → authenticate as the AGENT via Ed25519. The Agent table's
        // allowRead() is allowVerified — a bare unauthenticated GET /Agent returns
        // 403 AccessViolation (the dogfood symptom: the natural "did my agent
        // register?" check errored on a healthy install). A verified agent reads
        // the principal table for discovery, so sign the request with its key.
        const baseUrl = `http://127.0.0.1:${port}`;
        const agentId = opts.agent ?? process.env.FLAIR_AGENT_ID;
        if (agentId && !isValidAgentId(agentId)) {
          console.error(`Error: ${invalidAgentIdMessage(agentId)}`);
          process.exit(1);
        }
        const keysDir: string = opts.keysDir ?? process.env.FLAIR_KEY_DIR ?? defaultKeysDir();
        let res: Response;
        let sent: SentCredentials = { values: [], withhold: false };
        if (agentId) {
          const keyPath = resolveKeyPath(agentId) ?? agentKeyPath(keysDir, agentId);
          if (!existsSync(keyPath)) {
            console.error(`${render.icons.error} no key for agent '${agentId}' (looked in ${keysDir}). Pass --admin-pass, --admin-pass-file, --keys-dir, or a registered --agent.`);
            process.exit(1);
          }
          ({ res, sent } = await authFetchWithSentCredentials(baseUrl, agentId, keyPath, "GET", "/Agent"));
        } else {
          // No agent identity available either. Try anonymously, but if it 403s
          // (the common case), tell the user exactly how to authenticate rather
          // than dumping a raw AccessViolation.
          res = await fetch(`${baseUrl}/Agent`, { headers: { "Content-Type": "application/json" } });
        }
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          if (res.status === 403 && !agentId) {
            console.error(`${render.icons.error} 403 — listing agents requires authentication.`);
            console.error(`   Use ${render.wrap(render.c.cyan, "--agent <id>")} (or set FLAIR_AGENT_ID) to authenticate as a registered agent,`);
            console.error(`   or ${render.wrap(render.c.cyan, "--admin-pass")} / ${render.wrap(render.c.cyan, "--admin-pass-file")} / FLAIR_ADMIN_PASS for the admin view.`);
          } else {
            console.error(`${render.icons.error} ${describeHttpFailure(res.status, text, sent.values, sent.withhold)}`);
          }
          process.exit(1);
        }
        const data = await res.json();
        agents = Array.isArray(data) ? data.map((a: any) => ({ id: a.id, name: a.name, createdAt: a.createdAt })) : [];
      }
      agents.sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));

      if (mode === "json") {
        console.log(render.asJSON(agents));
        return;
      }
      if (agents.length === 0) {
        console.log(`${render.icons.info} ${render.wrap(render.c.dim, "no agents")}`);
        return;
      }
      console.log(`${render.wrap(render.c.bold, String(agents.length))} agents\n`);
      const cols: render.TableColumn[] = [
        { label: "id", key: "id", format: (v) => render.wrap(render.c.bold, String(v ?? "—")) },
        { label: "name", key: "name", format: (v) => String(v ?? "—") },
        { label: "created", key: "createdAt", format: (v) => render.wrap(render.c.dim, v ? String(v).slice(0, 10) : "—") },
      ];
      console.log(render.table(cols, agents as Array<Record<string, unknown>>));
    });

  agent
    .command("show <id>")
    .description("Show agent details")
    .option("--json", "Emit raw JSON response (also: pipe + FLAIR_OUTPUT=json)")
    .action(async (id: string, opts) => {
      const out = await rowOrNull(api("GET", `/Agent/${encodeRecordId(id)}`));
      const mode = render.resolveOutputMode(opts);
      if (mode === "json") console.log(render.asJSON(out));
      if (!out) {
        console.error(`Error: no agent '${id}' exists.`);
        process.exitCode = 1;
        return;
      }
      if (mode === "json") return;
      console.log(render.wrap(render.c.bold, String(out.id)));
      if (out.name) console.log(render.kv("name", String(out.name)));
      if (out.kind) console.log(render.kv("kind", render.wrap(render.c.cyan, String(out.kind))));
      if (out.status) {
        const statusColor = out.status === "active" ? render.c.green : out.status === "disabled" ? render.c.red : render.c.yellow;
        console.log(render.kv("status", render.wrap(statusColor, String(out.status))));
      }
      if (out.defaultTrustTier) console.log(render.kv("trust tier", String(out.defaultTrustTier)));
      // flair#941 — read the authority, not the mirror. See `principal show`.
      if (agentRecordIsAdmin(out)) console.log(render.kv("admin", render.wrap(render.c.magenta, "yes")));
      if (out.runtime) console.log(render.kv("runtime", String(out.runtime)));
      if (out.publicKey) console.log(render.kv("publicKey", render.wrap(render.c.dim, String(out.publicKey))));
      if (out.createdAt) console.log(render.kv("created", `${render.relativeTime(out.createdAt)} ${render.wrap(render.c.dim, `(${out.createdAt})`)}`));
      if (out.updatedAt && out.updatedAt !== out.createdAt) {
        console.log(render.kv("updated", `${render.relativeTime(out.updatedAt)} ${render.wrap(render.c.dim, `(${out.updatedAt})`)}`));
      }
    });

  addAdminPassOptions(
    agent
      .command("rotate-key <id>")
      .description("Rotate an agent's Ed25519 keypair")
      .option("--port <port>", "Harper HTTP port")
      .option("--ops-port <port>", "Harper operations API port"),
    "Admin password (or set FLAIR_ADMIN_PASS env)",
  )
    .option("--admin-user <name>", "Admin username for Basic auth (env: FLAIR_ADMIN_USER; default: admin)")
    .option("--keys-dir <dir>", "Directory for Ed25519 keys")
    .action(async (id: string, opts) => {
      // flair#2359 — the ONE agent-ID rule, before any key file is read or
      // written, and before any `fetch` call made by the command action.
      if (!isValidAgentId(id)) {
        console.error(`Error: ${invalidAgentIdMessage(id)}`);
        process.exit(1);
      }
      const httpPort = resolveHttpPort(opts);
      const opsPort = resolveOpsPort(opts);
      if (shouldShowInlineSecretWarning(opts.inlineAdminPass, false, new Set(["--admin-pass"]), "--admin-pass")) {
        console.error(INLINE_ADMIN_PASS_WARNING);
      }
      const adminPass: string = opts.adminPass ?? process.env.FLAIR_ADMIN_PASS ?? "";
      const adminUser = resolveAdminUser(opts.adminUser);
      const writtenKeysDir: string = opts.keysDir ?? defaultKeysDir();
      // Absolute, so that a printed command works from any directory. A `..` stays as
      // written: resolving it here would change which directories are created and checked.
      // An empty value (an unset shell variable) stays empty, so it fails before a request.
      const keysDir = writtenKeysDir === "" || isAbsolute(writtenKeysDir) ? writtenKeysDir : `${process.cwd()}${sep}${writtenKeysDir}`;

      if (!adminPass) {
        console.error("Error: --admin-pass, --admin-pass-file or FLAIR_ADMIN_PASS required for key rotation");
        process.exit(1);
      }

      // The complete port pair is resolved and checked before the keys directory
      // is prepared and before the rotation lock is taken.
      let pair: { httpPort: number; opsPort: number };
      try {
        // The resolvers can replace or round a supplied value, so it is checked as text first.
        for (const [what, value] of [
          ...(opts.port === undefined ? [] : [["supplied --port value", opts.port]]),
          ...(opts.opsPort === undefined ? [] : [["supplied --ops-port value", opts.opsPort]]),
          ["resolved HTTP port", httpPort],
          ["resolved operations port", opsPort],
        ]) {
          const port = Number(value);
          if (!/^\d+$/.test(String(value)) || port < 1 || port > 65535) {
            throw new Error(`the ${what} ${JSON.stringify(value)} is not an integer from 1 to 65535. Pass both ports (--port and --ops-port) for one instance.`);
          }
        }
        pair = resolveAgentHomeTarget({ port: httpPort, opsPort });
      } catch (err) {
        console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
        process.exitCode = 1;
        return;
      }

      try {
        ensureAgentKeysDir(keysDir);
      } catch (err) {
        if (err instanceof AgentKeyFileRefusal) {
          console.error(`Error: ${err.message}`);
          process.exit(1);
        }
        throw err;
      }
      const currentPrivPath = privKeyPath(id, keysDir);
      const currentPubPath = pubKeyPath(id, keysDir);
      // flair#3151 — the lock serializes rotations of this agent that use this
      // keys directory on a filesystem with reliable exclusive create. It is
      // taken before the current key is read and held through the read-back
      // check, the rename and the public-key write. A
      // second rotation of this agent in this keys directory retries and, if the
      // lock still exists, refuses here; a rotation in a different keys
      // directory uses a different lock file.
      const lockResult = acquireAgentRotationLock({ id, keysDir });
      if (lockResult.ok === false) {
        console.error(`Error: ${lockResult.message}`);
        process.exit(1);
      }
      const rotationLock = lockResult.lock;
      let backupPrivPath: string | undefined;
      let stagedPrivPath: string | undefined;
      let newPubKeyB64url = "";
      const server = { ...pair, adminUser };
      let replaced = false;
      try {
        // Read before writing: POSIX uses a no-follow descriptor; Windows reads by path.
        // A wide POSIX mode is reported; successful rotation replaces the file.
        let current: ReturnType<typeof readAgentKeyForRotation>;
        try {
          current = readAgentKeyForRotation(currentPrivPath);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.error(err instanceof AgentKeyFileRefusal ? `Error: ${message}` : `Error: could not read the current key ${currentPrivPath}: ${message}. No update was sent.`);
          process.exitCode = 1;
          return;
        }
        if (current?.widerThanOwnerOnly) {
          console.log(`Old key ${currentPrivPath} has group or world permission bits and is being replaced.`);
        }

        // flair#3489 slice 2b-ii — prepare under the server's id lock, after the
        // current key's safety checks and before a key is generated, backed up or
        // staged and before the rotation is sent. This replaces the raw row read: an
        // absent row keeps its message, a 403 policy refusal blames neither party,
        // and an answer `isServerUpgradeAnswer` recognizes gets the upgrade message.
        const creationTarget = {
          httpUrl: `http://127.0.0.1:${pair.httpPort}`,
          opsUrl: `http://127.0.0.1:${pair.opsPort}/`,
          adminUser,
          adminPass,
        };
        const prepared = await prepareAgentRotation(creationTarget, id);
        if (prepared.kind === "not_sent") {
          printCreationNotSent("preparation", prepared.remedy);
          console.error("No key was generated, backed up or updated.");
          process.exitCode = 1;
          return;
        }
        if (prepared.kind === "upgrade_required") {
          printServerUpgradeRequired(creationTarget.httpUrl, "preparation for key rotation", "rotate the key there");
          console.error("No key was generated, backed up or updated.");
          process.exitCode = 1;
          return;
        }
        if (prepared.kind === "refused") {
          if (prepared.status === 404 && prepared.code === "agent_not_found") {
            console.error(`Error: no agent '${id}' exists; no key was generated, backed up or updated.`);
          } else if (prepared.status === 403 && (prepared.code === "surface_principal_dormant" || prepared.code === "principal_policy_invalid")) {
            console.error(
              `Error: the server refused to prepare key rotation for '${id}' (HTTP 403 ${prepared.code}); no key was generated, backed up or updated. ` +
                `This code can refer to the calling administrator or to '${id}'.`,
            );
          } else {
            console.error(`Error: the server refused to prepare key rotation for '${id}' (HTTP ${prepared.status} ${prepared.code}); no key was generated, backed up or updated.`);
          }
          process.exitCode = 1;
          return;
        }
        if (prepared.kind !== "prepared") {
          printCreationUnconfirmed(
            "the preparation read",
            id,
            creationTarget,
            prepared.kind === "unconfirmed" ? prepared.observed : "unexpected version",
          );
          console.error("No key was generated, backed up or updated.");
          process.exitCode = 1;
          return;
        }
        const expectedVersion = prepared.version;

        // Generate new keypair
        console.log(`Generating new keypair for agent '${id}'...`);
        const kp = nacl.sign.keyPair();
        const newSeed = kp.secretKey.slice(0, 32);
        newPubKeyB64url = b64url(kp.publicKey);

        // Back up the current key to a NEW timestamped file. An existing backup
        // is never replaced or written into.
        if (current) {
          backupPrivPath = `${currentPrivPath}.bak.${rotationBackupStamp()}`;
          try {
            createAgentKeyBackup(backupPrivPath, current.bytes);
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
              console.error(`Error: backup path ${backupPrivPath} already exists; move it aside and run again.`);
            } else {
              const message = err instanceof Error ? err.message : String(err);
              console.error(`Error: could not back up the current key to ${backupPrivPath}: ${message}. No update was sent; the current key is unchanged.`);
            }
            process.exitCode = 1;
            return;
          }
          console.log(`Old key backed up to: ${backupPrivPath}`);
        }

        // Stage the new private key before the update is sent. A staging failure
        // sends no update and leaves the current key unchanged.
        try {
          stagedPrivPath = stageAgentKeyFile(currentPrivPath, newSeed);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const backup = backupPrivPath ? ` The old key backup is ${backupPrivPath}.` : "";
          console.error(`Error: could not stage the new private key next to ${currentPrivPath}: ${message}. No update was sent; the current key is unchanged.${backup}`);
          process.exitCode = 1;
          return;
        }

        // Update the stored key through the server's administrator command. Three
        // cases are reported apart: the request was not sent, a proven refusal from
        // the closed no-write table, and an uncertain outcome with its recheck. Each
        // leaves the staged key, and the current key and its backup if there was one.
        console.log(`Updating public key in Flair via the administrator command...`);
        const rotation = await rotateAgentKey(creationTarget, id, expectedVersion, newPubKeyB64url);
        if (rotation.kind === "not_sent") {
          printCreationNotSent("key rotation", rotation.remedy);
          console.error(rotationKeptKeyMessage(stagedPrivPath, currentPrivPath, backupPrivPath, "the request was not sent"));
          process.exitCode = 1;
          return;
        }
        if (rotation.kind === "refused") {
          console.error(
            rotationKeptKeyMessage(stagedPrivPath, currentPrivPath, backupPrivPath,
              `the server refused the rotation (HTTP ${rotation.status} ${rotation.code}); this request committed no Agent update`),
          );
          process.exitCode = 1;
          return;
        }
        if (rotation.kind === "unconfirmed") {
          console.error(rotationStagedKeyMessage(id, server, newPubKeyB64url, stagedPrivPath, currentPrivPath, backupPrivPath, `the rotation command's outcome is not confirmed (${rotation.observed}).`, false));
          printCreationUnconfirmed("the key rotation", id, creationTarget, rotation.observed);
          process.exitCode = 1;
          return;
        }
        // A 2xx that changed no row is a failure: require the stored public key
        // to match the staged key before the rename.
        const readback = await readAgentPublicKeyAfterUpdate(opsPort, id, adminUser, adminPass);
        if (readback.ok === false) {
          console.error(
            rotationStagedKeyMessage(id, server, newPubKeyB64url, stagedPrivPath, currentPrivPath, backupPrivPath, `the update was sent, but reading the Agent row back failed: ${readback.reason}.`, true),
          );
          process.exitCode = 1;
          return;
        }
        if (readback.publicKey !== newPubKeyB64url) {
          console.error(
            rotationStagedKeyMessage(id, server, newPubKeyB64url, stagedPrivPath, currentPrivPath, backupPrivPath, "the update was sent, but the Agent row's public key does not match the new key.", true),
          );
          process.exitCode = 1;
          return;
        }
        console.log(`Public key updated in Flair ✓`);

        // Replace the current key by rename. A failed rename keeps the staged file.
        try {
          replaceAgentKeyFile(currentPrivPath, stagedPrivPath);
          replaced = true;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.error(
            rotationStagedKeyMessage(id, server, newPubKeyB64url, stagedPrivPath, currentPrivPath, backupPrivPath, `the update was verified, but replacing ${currentPrivPath} failed (${message}).`, true),
          );
          process.exitCode = 1;
          return;
        }

        try {
          writeFileSync(currentPubPath, Buffer.from(kp.publicKey));
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.error(rotationReplacedKeyMessage(currentPrivPath, `writing the public key to ${currentPubPath} failed (${message}).`, backupPrivPath));
          process.exitCode = 1;
          return;
        }
        console.log(`New private key written: ${currentPrivPath} ✓`);

        await agentRotationTestPause();

        // Verify new key works
        console.log(`Verifying new Ed25519 auth...`);
        const httpUrl = `http://127.0.0.1:${httpPort}`;
        let verifyRes: Response;
        try {
          verifyRes = await authFetch(httpUrl, id, currentPrivPath, "GET", `/Agent/${encodeRecordId(id)}`);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.error(rotationReplacedKeyMessage(currentPrivPath, `the new key's auth verification failed (${message}).`, backupPrivPath));
          process.exitCode = 1;
          return;
        }
        if (!verifyRes.ok) {
          console.error(rotationReplacedKeyMessage(currentPrivPath, `the new key's auth verification failed (${verifyRes.status}).`, backupPrivPath));
          process.exitCode = 1;
          return;
        }
        console.log(`Ed25519 auth verified ✓`);

        console.log(`\n✅ Key rotation complete for agent '${id}'`);
        console.log(`   New public key: ${newPubKeyB64url}`);
        console.log(`   Private key:    ${currentPrivPath}`);
        if (backupPrivPath) console.log(`   Old key backup: ${backupPrivPath}`);
      } catch (err) {
        // A failure no step above reported: print it, set the exit code and
        // return, so the queued stderr drains and `finally` releases the lock.
        const detail = `key rotation for '${id}' failed: ${err instanceof Error ? err.message : String(err)}.`;
        if (replaced) {
          console.error(rotationReplacedKeyMessage(currentPrivPath, detail, backupPrivPath));
        } else if (stagedPrivPath) {
          console.error(rotationStagedKeyMessage(id, server, newPubKeyB64url, stagedPrivPath, currentPrivPath, backupPrivPath, detail, false));
        } else {
          console.error(`Error: ${detail} No update was sent and the current key was not replaced.`);
        }
        process.exitCode = 1;
      } finally {
        rotationLock.release();
      }
    });

  // ─── flair agent remove ──────────────────────────────────────────────────────

  addAdminPassOptions(
    agent
      .command("remove <id>")
      .description("Remove an agent, its memories and its soul entries from this Flair instance")
      .option("--keep-keys", "Do not delete key files from disk")
      .option("--port <port>", "Harper HTTP port")
      .option("--ops-port <port>", "Harper operations API port"),
    "Admin password (or set FLAIR_ADMIN_PASS env)",
  )
    .option("--admin-user <name>", "Admin username for Basic auth (env: FLAIR_ADMIN_USER; default: admin)")
    .option("--keys-dir <dir>", "Directory for Ed25519 keys")
    .option("--force", "Skip interactive confirmation (required when stdin is not a TTY)")
    .action(async (id: string, opts) => {
      const adminPass: string = opts.adminPass ?? process.env.FLAIR_ADMIN_PASS ?? "";
      const adminUser = resolveAdminUser(opts.adminUser);
      const keysDir: string = opts.keysDir ?? defaultKeysDir();

      if (!adminPass) {
        console.error("Error: --admin-pass, --admin-pass-file or FLAIR_ADMIN_PASS required for agent remove");
        process.exit(1);
      }

      const auth = `Basic ${Buffer.from(`${adminUser}:${adminPass}`).toString("base64")}`;
      const instance = await resolveLocalDeleteInstance(opts, resolveOpsPort, auth);

      async function opsPost(body: unknown): Promise<Response> {
        return fetch(instance.opsUrl, {
          method: "POST",
          redirect: "error",
          headers: { "Content-Type": "application/json", Authorization: auth },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10_000),
        });
      }

      // The proven local pair, as the target of the administrator command.
      const mutationTarget = { httpUrl: instance.baseUrl, opsUrl: instance.opsUrl, adminUser, adminPass };

      // The display name, for the prompt and the --force line, and the creation
      // time, for the failure texts: the existence check is the preparation below.
      const agentRes = await opsPost({ operation: "search_by_value", database: "flair", table: "Agent", search_attribute: "id", search_value: id, get_attributes: ["id", "name", "createdAt"] });
      const agentData = agentRes.ok ? await agentRes.json().catch(() => null) : null;
      // The operations API reads a `*` in the value as a wildcard, so the answer can
      // hold other agents' rows.
      const agentRow = Array.isArray(agentData) ? agentData.find((row: any) => row?.id === id) : undefined;
      const agentName = agentRow?.name ?? id;
      const createdAt: unknown = agentRow?.createdAt;

      // A failed run can end after someone else removed the id and added it again,
      // and the next run removes whatever agent has the id. The creation time tells
      // the two apart: PUT, PATCH and a key rotation keep it. The public key does
      // not: `flair agent add` uses a kept key file again.
      const instanceEnv = `FLAIR_URL=${instance.baseUrl}/ FLAIR_OPS_TARGET=${instance.opsUrl}`;
      const instanceCredentials = `set FLAIR_ADMIN_USER to '${adminUser}' and FLAIR_ADMIN_PASS to its password, and unset FLAIR_TOKEN`;
      const lookAtRow = `Look at the row before you run this command again: \`${instanceEnv} flair agent show -- ${isValidAgentId(id) ? id : quotePosixPath(id)}\` (${instanceCredentials}). `;
      const lookForNewAgent = lookAtRow +
        (typeof createdAt === "string" && /^[\d:.TZ+-]+$/.test(createdAt)
          ? `This run read the agent created at ${createdAt}. If the row shows another time, do not run this command again: it can be a new agent, and the next run would remove it.`
          : "If the id was added again since, do not run this command again: the next run would remove that new agent.");
      // What a missing row means depends on the step that failed. This is for a
      // run that removed no Agent row; an unconfirmed `remove` has its own words.
      const lookThenRun = `${lookForNewAgent} If no row is stored, there is no Agent row left to remove: the next run looks for rows left for the id.`;

      // Prepare BEFORE the prompt: the server's own read decides whether the row
      // exists and answers the version a removal must carry. An older server
      // gets the upgrade message here, with no fallback to the operations API.
      const prepared = await prepareAgentRemoval(mutationTarget, id);
      // A 404 from the first preparation does not end the run: an id whose Agent
      // row is gone can still have Memory, Soul and pointer rows left for it (on
      // the server, `flair mcp revoke` deletes only the Agent row). This command
      // deletes the Memory and Soul rows. For a pointer row whose Memory is gone
      // it stops and prints the `flair rem light` command that clears it. The
      // scans below decide; nothing found keeps today's message.
      let absentRow = false;
      if (prepared.kind === "refused" && prepared.status === 404 && prepared.code === "agent_not_found") {
        absentRow = true;
      } else if (prepared.kind === "not_sent") {
        printCreationNotSent("removal preparation", prepared.remedy);
        return;
      } else if (prepared.kind === "upgrade_required") {
        printServerUpgradeRequired(mutationTarget.httpUrl, "preparation for agent removal", "remove the agent there");
        process.exitCode = 1;
        return;
      } else if (prepared.kind === "refused") {
        if (prepared.status === 403 && (prepared.code === "surface_principal_dormant" || prepared.code === "principal_policy_invalid")) {
          console.error(
            `Error: the server refused to prepare agent removal for '${id}' (HTTP 403 ${prepared.code}); nothing was deleted. ` +
              `This code refers to the calling administrator: removal applies no kind rule to '${id}'.`,
          );
        } else {
          console.error(`Error: the server refused to prepare agent removal for '${id}' (HTTP ${prepared.status} ${prepared.code}); nothing was deleted.`);
        }
        process.exitCode = 1;
        return;
      } else if (prepared.kind !== "prepared") {
        // A preparation changes no row and sets no fence, so there is nothing to
        // recheck.
        console.error(`Error: could not confirm the removal's preparation for '${id}' (${prepared.observed}); nothing was deleted. ${lookThenRun}`);
        process.exitCode = 1;
        return;
      }
      const expectedVersion = prepared.kind === "prepared" ? prepared.version : "";

      async function scanOwnedIds(table: "Memory" | "Soul"): Promise<string[]> {
        const res = await opsPost({
          operation: "search_by_conditions", database: "flair", table, operator: "and",
          conditions: [{ search_attribute: "agentId", search_type: "equals", search_value: id }],
          get_attributes: ["id", "agentId"],
        });
        if (!res.ok) throw new Error(`operations API returned ${res.status}`);
        const rows: unknown = await res.json();
        if (!Array.isArray(rows) || !rows.every((row: any) => typeof row?.id === "string" && row.id.length > 0)) {
          throw new Error("returned an unexpected response");
        }
        for (const row of rows) {
          if (row.agentId !== id) {
            const error = new Error(`${table} row '${row.id}' does not belong to agent '${id}'`);
            error.name = "AgentRemoveOwnerMismatchError";
            throw error;
          }
        }
        return rows.map((row: { id: string }) => row.id);
      }

      async function initialScan(table: "Memory" | "Soul"): Promise<string[]> {
        try {
          return await scanOwnedIds(table);
        } catch (error) {
          const failure = new Error(`The ${table} scan for agent '${id}' failed: ${error instanceof Error ? error.message : String(error)}; nothing was removed.`, { cause: error });
          if (error instanceof Error) failure.name = error.name;
          throw failure;
        }
      }
      const memoryIds = await initialScan("Memory");
      const memoryCount = memoryIds.length;
      const soulIds = await initialScan("Soul");

      if (absentRow) {
        let pointers: string[];
        try {
          pointers = await scanLeftoverPointers();
        } catch (error) {
          console.error(`Error: the MemoryHostSource scan for '${id}' failed (${error instanceof Error ? error.message : String(error)}); nothing was deleted.`);
          process.exitCode = 1;
          return;
        }
        const keyFiles = opts.keepKeys ? [] : [...agentKeyFiles(id, keysDir)];
        if (memoryCount === 0 && soulIds.length === 0 && pointers.length === 0) {
          // Name the key files, never delete them here: with no row and nothing
          // left, nothing on this instance shows that the key is not in use on
          // another one.
          const kept = keyFiles.length === 0
            ? ""
            : ` Key files for it are still on this host: ${keyFiles.join(", ")}. Delete them yourself if the agent must not return.`;
          console.error(`Error: no agent '${id}' exists; nothing was deleted.${kept}`);
          process.exitCode = 1;
          return;
        }
        // Printed before the confirmation, which does not name the key files.
        // A leftover pointer row stops the run before the key files, so the line
        // does not promise their deletion then.
        console.log(
          `No Agent row exists for '${id}'; ${memoryCount} Memory row(s) and ${soulIds.length} Soul row(s) carry the id.` +
            (pointers.length === 0
              ? ""
              : ` ${pointers.length} leftover memory pointer row(s) carry it too: while one is left, the run ends with an error and keeps the key files.`) +
            (keyFiles.length === 0
              ? ""
              : ` These key files on this host are deleted ${pointers.length === 0 ? "too" : "only if none is left by then"}: ${keyFiles.join(", ")}.`),
        );
      }

      // Both paths' failure texts say what became of the Agent row; one value
      // fills that clause for a removal and for a row that was already gone.
      const agentRowState = absentRow
        ? `no Agent row was found for '${id}'`
        : "the Agent record was not deleted";

      // For a run whose last answer about the Agent row was that there is none.
      const lookFirst = `${lookAtRow}An earlier read in this run found no Agent row. If one is stored now, do not run this command again: it was added since, and the next run would remove it.`;
      // For a later read that found a row.
      const lookAtAddedRow = `${lookAtRow}The row was added after this run found none. If that agent must stay, do not run this command again: the next run would remove it.`;

      /** Why this answer does not show an absent row, and what to do; null when it does. */
      const notAbsent = (answer: Awaited<ReturnType<typeof prepareAgentRemoval>>): { detail: string; advice: string } | null => {
        if (answer.kind === "prepared") return { detail: "the server found an Agent row for it", advice: lookAtAddedRow };
        if (answer.kind === "refused") {
          return answer.status === 404 && answer.code === "agent_not_found"
            ? null
            : { detail: `the server refused the read (HTTP ${answer.status} ${answer.code})`, advice: lookFirst };
        }
        if (answer.kind === "unconfirmed") return { detail: answer.observed, advice: lookFirst };
        return { detail: answer.kind === "upgrade_required" ? "the server did not accept the preparation" : "the request was not sent", advice: lookFirst };
      };

      /**
       * The absent path sends no version-bound `remove`, so an Agent row created
       * since the last read is found only by reading again. Returns false when
       * the run must stop. A row created between this read and the next delete
       * is not seen.
       */
      async function stillAbsent(done: string): Promise<boolean> {
        const found = notAbsent(await prepareAgentRemoval(mutationTarget, id));
        if (found === null) return true;
        console.error(`Error: could not confirm again that '${id}' has no Agent row (${found.detail}). ${done}Its key files were kept. ${found.advice}`);
        process.exitCode = 1;
        return false;
      }

      // Pointer rows are keyed by `memoryId` and stamped with their author. A
      // purge that stopped with pointer rows left over (`memory_purge_pointer_cleanup_failed`)
      // ends that run, and a second run scans live Memory rows only, so these
      // no longer appear there: scan them by author before the Agent row goes.
      // An administrator can write another agent's Memory, so a pointer stamped
      // with this id can belong to a Memory that is still stored. The orphan
      // sweep keeps that one; only a pointer whose Memory is gone is left over.
      async function scanLeftoverPointers(): Promise<string[]> {
        const res = await opsPost({
          operation: "search_by_conditions", database: "flair", table: "MemoryHostSource", operator: "and",
          conditions: [{ search_attribute: "authorId", search_type: "equals", search_value: id }],
          get_attributes: ["memoryId", "authorId"],
        });
        if (!res.ok) throw new Error(`operations API returned ${res.status}`);
        const rows: unknown = await res.json();
        if (!Array.isArray(rows) || !rows.every((row: any) => typeof row?.memoryId === "string" && row.memoryId.length > 0)) {
          throw new Error("returned an unexpected response");
        }
        for (const row of rows) {
          if (row.authorId !== id) {
            const error = new Error(`MemoryHostSource row '${row.memoryId}' does not belong to agent '${id}'`);
            error.name = "AgentRemoveOwnerMismatchError";
            throw error;
          }
        }
        const pointers = rows.map((row: { memoryId: string }) => row.memoryId);
        if (pointers.length === 0) return [];
        const memories = await opsPost({ operation: "search_by_id", database: "flair", table: "Memory", ids: pointers, get_attributes: ["id"] });
        if (!memories.ok) throw new Error(`the Memory lookup returned ${memories.status}`);
        const stored: unknown = await memories.json();
        if (!Array.isArray(stored) || !stored.every((row: any) => row === null || typeof row?.id === "string")) {
          throw new Error("the Memory lookup returned an unexpected response");
        }
        const storedIds = new Set(stored.map((row: { id: string } | null) => row?.id));
        return pointers.filter((memoryId) => !storedIds.has(memoryId));
      }

      // Confirmation
      const isInteractive = process.stdin.isTTY;
      if (!opts.force && !isInteractive) {
        console.error("Error: stdin is not a TTY. Use --force to skip confirmation.");
        process.exit(1);
      }
      // A sync never creates an id outside the rule, and `principal disable` refuses one.
      if (isValidAgentId(id)) {
        // Always with the port: without one, `principal disable` acts on the instance FLAIR_URL names.
        const disable = principalCommandFor("disable", id, recoveryHint(mutationTarget));
        const notice = await pairedInstancesNotice(() => api("GET", "/FederationPeers", undefined, {
          baseUrl: instance.baseUrl, opsUrl: instance.opsUrl, explicitAdminPass: adminPass, adminUser, agentId: null, deadlineMs: 10_000,
        }), absentRow ? "" : disable);
        if (notice) console.log(notice);
      }
      if (!opts.force) {
        console.log(absentRow
          ? `⚠️  About to permanently delete the rows left for '${id}' (no Agent row exists)`
          : `⚠️  About to permanently remove agent '${agentName}' (${id})`);
        console.log(`   Memories to delete: ${memoryCount}`);
        process.stdout.write(`\nType 'yes' to confirm: `);
        const answer = await new Promise<string>((resolve) => {
          let buf = "";
          process.stdin.setEncoding("utf-8");
          process.stdin.resume();
          process.stdin.on("data", (chunk: string) => {
            buf += chunk;
            if (buf.includes("\n")) { process.stdin.pause(); resolve(buf.trim()); }
          });
        });
        if (answer !== "yes") {
          console.log("Aborted.");
          process.exit(0);
        }
      } else {
        console.log(absentRow
          ? `Deleting the rows left for '${id}' (no Agent row exists)...`
          : `Removing agent '${agentName}' (${id}) with ${memoryCount} memories...`);
      }

      // Prepare again, after the confirmation if there is one, and require the same version
      // before the first deletion: dependent rows are deleted one by one and
      // irreversibly, so a row that changed in between must be re-run.
      const confirmed = await prepareAgentRemoval(mutationTarget, id);
      if (absentRow) {
        // The second preparation must answer the same 404: a row (or any other
        // answer) means this run's scans may be stale.
        const found = notAbsent(confirmed);
        if (found !== null) {
          console.error(`Error: could not confirm again that '${id}' has no Agent row (${found.detail}); nothing was deleted. ${found.advice}`);
          process.exitCode = 1;
          return;
        }
      } else if (confirmed.kind !== "prepared" || confirmed.version !== expectedVersion) {
        const detail = confirmed.kind === "prepared"
          ? "the stored version changed"
          : confirmed.kind === "refused"
            ? `the server refused the read (HTTP ${confirmed.status} ${confirmed.code})`
            : confirmed.kind === "unconfirmed"
              ? confirmed.observed
              : confirmed.kind === "upgrade_required"
                ? "the server did not accept the preparation"
                : "the request was not sent";
        console.error(`Error: the agent row for '${id}' could not be confirmed again before the first deletion (${detail}); nothing was deleted. ${lookThenRun}`);
        process.exitCode = 1;
        return;
      }

      // Delete the scanned memories through the server's physical-removal
      // path. A skill-tagged row expands to its whole lineage there, so
      // superseded version rows go too. An accepted DELETE of a non-reserved
      // skill closes its head; the reserved `using-flair` seed is physically
      // deleted. A response that does not list every scanned id as
      // removed stops the command before the Agent record is deleted.
      if (memoryCount > 0) {
        console.log(`Deleting ${memoryCount} memories...`);
        const purge = await api("POST", "/MemoryPurge", { ids: memoryIds }, {
          baseUrl: instance.baseUrl,
          explicitAdminPass: adminPass, adminUser, agentId: null,
        });
        confirmedPurgeIds(purge, memoryIds);
      }

      // After the purge began, no later failure may read as "nothing changed";
      // before one ran there were no memories to delete.
      const memoriesGone = memoryCount > 0
        ? `the memories scanned for '${id}' were already deleted, `
        : "";
      const MemoriesGone = memoryCount > 0
        ? `The memories scanned for '${id}' were already deleted. `
        : `The scans for '${id}' found no memories to delete. `;

      if (absentRow && !(await stillAbsent(`${MemoriesGone}No Soul row was deleted. `))) return;
      if (soulIds.length > 0) {
        console.log(`Deleting ${soulIds.length} soul entries...`);
        for (const soulId of soulIds) {
          try {
            const soulDel = await opsPost({ operation: "delete", database: "flair", table: "Soul", ids: [soulId] });
            if (!soulDel.ok) {
              const text = await soulDel.text().catch(() => "");
              throw new Error(`operations API returned ${soulDel.status}: ${text}`);
            }
          } catch (error) {
            throw new Error(
              `Failed to delete Soul '${soulId}': ${error instanceof Error ? error.message : String(error)}; ` +
                `${memoriesGone}scanned Soul rows may already be deleted, ` +
                `and ${agentRowState}, with its key files kept.`,
              { cause: error },
            );
          }
        }
      }
      let remainingIds: string[];
      try {
        remainingIds = await scanOwnedIds("Soul");
      } catch (error) {
        const failure = new Error(
          `The Soul deletion for agent '${id}' could not be confirmed: ${error instanceof Error ? error.message : String(error)}; ` +
          `${memoriesGone}these scanned Soul rows may remain, ` +
          `and ${agentRowState}, with its key files kept: ${soulIds.join(", ") || "(none scanned)"}.`,
          { cause: error },
        );
        if (error instanceof Error) failure.name = error.name;
        throw failure;
      }
      if (remainingIds.length > 0) {
        throw new Error(
          `The Soul deletion for agent '${id}' was not confirmed; ${memoriesGone}` +
            `these Soul rows remain, and ${agentRowState}, with its key files kept: ${remainingIds.join(", ")}.`,
        );
      }

      // Pointer rows for purged memories whose cleanup failed are invisible to
      // a second run's live-Memory scan; they must be gone before the Agent row
      // goes, and an unreadable scan or Memory lookup stops the command too.
      let leftoverPointers: string[];
      try {
        leftoverPointers = await scanLeftoverPointers();
      } catch (error) {
        console.error(
          `Error: the MemoryHostSource scan for '${id}' failed (${error instanceof Error ? error.message : String(error)}); ` +
            `${memoriesGone}the Soul rescan found no rows left, ${agentRowState}, and its key files were kept.`,
        );
        process.exitCode = 1;
        return;
      }
      if (leftoverPointers.length > 0) {
        // `rem light` has no option for the operations endpoint or the administrator, and it
        // sends an administrator password from the environment only when it can prove the
        // instance's two ports. Otherwise a FLAIR_AGENT_ID signs before its --agent.
        const cleanup = isValidAgentId(id)
          ? `\`${instanceEnv} flair rem light --agent ${id}\``
          : `a fleet-wide \`${instanceEnv} flair rem light\`, with FLAIR_AGENT_ID unset (the id is outside the agent-ID rule; ` +
            "that run also expires and archives other agents' eligible rows)";
        console.error(
          `Error: ${leftoverPointers.length} memory pointer row(s) for '${id}' point to a Memory that is no longer stored: ${leftoverPointers.join(", ")}. ` +
            `${MemoriesGone}The Soul rescan found no rows left, ${agentRowState}, and its key files were kept. ` +
            `Clean them on ${instance.baseUrl} with ${cleanup}; for that run, ${instanceCredentials}. ` +
            (absentRow ? lookFirst : lookThenRun),
        );
        process.exitCode = 1;
        return;
      }

      // Delete the Agent row through the server's administrator command, with
      // the version the second preparation confirmed.
      // The absent path has no Agent row to remove: it reads once more that there
      // is none before the key files go.
      if (absentRow && !(await stillAbsent(`${MemoriesGone}The Soul rescan found no rows left. `))) return;
      const removal = absentRow ? null : await removeAgentViaAdminMutation(mutationTarget, id, expectedVersion);
      if (removal && removal.kind !== "deleted") {
        const dependents = `${MemoriesGone}The Soul rescan found no rows left. `;
        let detail: string;
        let state = "The Agent row may remain, and its key files were kept. ";
        let next: string;
        if (removal.kind === "unconfirmed") {
          detail = `its answer was not a confirmed deletion (${removal.observed})`;
          // A fence on the id refuses later commands for a new agent too, so the
          // recheck is for any stored row.
          next = `${lookForNewAgent} ` +
            (isValidAgentId(id)
              ? `If a row is stored, recheck on the same worker before anything else, also when it is a new agent: ${principalCommandFor("recheck", id, recoveryHint(mutationTarget))}. `
              : "Recheck cannot take this id (it is outside the agent-ID rule). ") +
            "If no row is stored, the removal may have landed: delete the key files yourself if the agent must not return; an id left fenced needs a worker restart before it can be added again.";
        } else if (removal.kind === "refused" && removal.status === 404 && removal.code === "agent_not_found") {
          detail = `the server found no Agent row (HTTP 404 ${removal.code})`;
          state = "Its key files were kept. ";
          next = "Delete the key files yourself if the agent must not return.";
        } else {
          // A proven refusal or a request that was not sent: this request
          // deleted nothing and set no fence, so there is nothing to recheck.
          detail = removal.kind === "refused"
            ? `the server refused it (HTTP ${removal.status} ${removal.code}), so this request did not delete the row`
            : `the request was not sent${removal.remedy === undefined ? "" : ` (${removal.remedy})`}`;
          next = lookThenRun;
        }
        console.error(`Error: removing the Agent row for '${id}' failed: ${detail}. ${dependents}${state}${next}`);
        process.exitCode = 1;
        return;
      }

      // Delete key files (unless --keep-keys)
      if (!opts.keepKeys) {
        const keys = removeAgentKeyFiles(id, keysDir);
        console.log(
          keys.manual
            ? `Key files for '${id}' are not deleted by this command (the id is outside the agent-ID rule); clean them up manually.`
            : `Removed ${keys.removed.length} key file(s).`,
        );
      } else {
        console.log("Key files preserved (--keep-keys).");
      }

      console.log(absentRow
        ? `\n✅ The rows left for '${id}' were deleted; it had no Agent row.`
        : `\n✅ Agent '${id}' removed successfully`);
    });

  addAdminPassOptions(
    agent
      .command("stamp-home")
      .description("Back-fill the home instance (originatorInstanceId) on home-less Agent rows with no federation-sync provenance")
      .option("--port <port>", "Harper HTTP port")
      .option("--ops-port <port>", "Harper operations API port"),
    "Admin password (or set FLAIR_ADMIN_PASS)",
    { adminPassFileHelp: "Read the admin password from a file (owner-only permissions enforced)" },
  )
    .option("--admin-user <name>", "Admin username for Basic auth (env: FLAIR_ADMIN_USER; default: admin)")
    .option("--apply", "Write the home; without it the command is a dry run and writes nothing")
    .action(async (opts) => {
      let target: { httpPort: number; opsPort: number };
      try {
        // flair#2474 — pair the ops port (the roster read) with the HTTP port (the
        // guarded PATCH). A target the configured pair contradicts, or one with a
        // single port named and no complete configured pair, is refused by name
        // (see resolveAgentHomeTarget).
        target = resolveAgentHomeTarget(opts);
      } catch (err: any) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }
      const opsPort = target.opsPort;
      const adminUser = resolveAdminUser(opts.adminUser);
      let adminPass: string | undefined;
      try {
        adminPass = resolveLocalAdminPass(opts.adminPass);
      } catch (err: any) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }
      if (!adminPass) {
        console.error(
          "Error: --admin-pass, --admin-pass-file or FLAIR_ADMIN_PASS required (or ensure ~/.flair/admin-pass exists, created by `flair init`)",
        );
        process.exit(1);
      }
      const opsUrl = `http://127.0.0.1:${opsPort}/`;
      const httpUrl = `http://127.0.0.1:${target.httpPort}/`;
      const auth = `Basic ${Buffer.from(`${adminUser}:${adminPass}`).toString("base64")}`;

      const localInstanceId = await resolveTargetInstanceId(agentHomeEndpoint(opsUrl, adminUser, adminPass));
      const result = await runAgentHomeStamp({
        opsUrl,
        httpUrl,
        adminUser,
        authHeader: auth,
        localInstanceId,
        apply: Boolean(opts.apply),
      }).catch((err: any) => {
        console.error(`Error: ${err.message}`);
        process.exitCode = 1;
        return null;
      });
      if (result === null) return;
      if (result.reason === "roster-unreadable") {
        console.error("Error: could not read the stored Agent roster; nothing was changed.");
        process.exit(1);
      }
      const plan = result.plan;
      if (plan.homeLess.length === 0) {
        console.log(`${render.icons.ok} Every stored agent row names a home instance.`);
        return;
      }
      console.log(
        `${plan.homeLess.length} agent row(s) have no home instance` +
          (localInstanceId ? ` (this instance is ${localInstanceId})` : ""),
      );
      for (const id of plan.homeLess) {
        const inSync = plan.sync.includes(id);
        console.log(`     ${inSync ? "list only (sync-originated):" : "stamp:"} ${id}`);
      }
      if (result.reason === "no-canonical-id") {
        console.error(
          "Error: could not confirm a single canonical Instance row to stamp as the home; nothing was written.",
        );
        process.exitCode = 1;
        return;
      }
      if (!opts.apply) {
        console.log(
          `Dry run — nothing written. Re-run with --apply to stamp ${plan.stampable.length} row(s); ` +
            `${plan.sync.length} sync-originated row(s) are never stamped.`,
        );
        return;
      }
      for (const line of stampLeftoverLines(result)) console.log(line);
      console.log(`${render.icons.ok} Stamped the home instance on ${result.stamped.length} row(s).`);
    });
}
