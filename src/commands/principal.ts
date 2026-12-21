/**
 * principal.ts — `flair principal` command group (flair#1632 / epic #1618).
 *
 * Extracted from src/cli.ts with ZERO behavior change. Owns the `principal`
 * commander registration and its `add` / `list` / `show` / `enable` /
 * `disable` / `promote` handlers (1.0 identity management; Principal extends
 * Agent).
 *
 * SECURITY: multi-tenant / ownership scoping, admin-role checks, and the
 * ops-API trust-tier writes are moved verbatim. No auth, scope, or
 * admin-classification logic was altered.
 *
 * ADMIN_ROLE / agentRecordIsAdmin live here because the flair#941 authority
 * model is defined by principal/admin identity. agentRecordIsAdmin is exported
 * so src/cli.ts can re-export it to the already-extracted agent module.
 *
 * Shared cli.ts-local helpers are injected via bindCli() so this module never
 * imports src/cli.ts (avoids the import cycle and keeps it inside the strict
 * tsconfig.check.src.json set).
 *
 * Compiled with the rest of src/ under tsconfig.check.src.json (strict).
 */
import { Command } from "commander";
import nacl from "tweetnacl";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import * as render from "../render.js";
import { defaultKeysDir,
  resolveLocalAdminPass,
  resolveAdminUser,
  addAdminPassOptions,
} from "../lib/auth-resolve.js";
import { ensureAgentKeysDir, readOrCreateAgentKey } from "../lib/agent-key-file.js";
import { resolveOpsUrl } from "../lib/mcp-enable.js";
import { agentHomeEndpoint, planAgentHomeWrite, readStoredAgentHome, readStoredAgentRow, resolveTargetInstanceId, AGENT_HOME_IMMUTABLE_ERROR, AGENT_PRINCIPAL_WRITE_BACK_FIELD, AGENT_PRINCIPAL_WRITE_BACK_NO_ROW_ERROR, type StoredAgentHomeRead } from "../lib/agent-home.js";
import { redactUrl } from "./federation.js";
import { proveLocalInstancePair } from "../lib/local-instance-pair.js";
import {
  isKnownNoWrite,
  isServerRefusalCode,
  postAgentAdminMutation,
  strictUpdateAcknowledgement,
  verifyAgentAdminMutationBody,
  type AgentAdminMutationPostResult,
} from "../lib/agent-admin-mutation.js";
import { encodeRecordId } from "../lib/record-id-path.js";
import { invalidAgentIdMessage, isValidAgentId } from "../lib/agent-id-rule.js";
import { invalidAgentKindMessage, isActingPrincipalKind } from "../lib/principal-kind.js";
import { isPrincipalDeactivated } from "../lib/principal-status.js";
import {
  linkPrincipalMapping,
  unlinkPrincipalMapping,
  listPrincipalMappings,
} from "../lib/mcp-enable.js";

export type PrincipalCli = {
  api: (method: string, path: string, body?: any, options?: any) => Promise<any>;
  b64url: (bytes: Uint8Array) => string;
  privKeyPath: (agentId: string, keysDir: string) => string;
  pubKeyPath: (agentId: string, keysDir: string) => string;
  relativeTime: (iso: string | null | undefined) => string;
  resolveOpsPort: (opts: { opsPort?: string | number; port?: string | number }) => number;
  resolveHttpPort: (opts: { port?: string | number; dataDir?: string }, mode?: "address" | "create") => number;
  resolveAgentHomeTarget: (opts: { port?: string | number; opsPort?: string | number; dataDir?: string }) => { httpPort: number; opsPort: number };
};

let cli: PrincipalCli;

/** Bind shared CLI helpers. cli.ts calls this immediately before register(program). */
export function bindCli(fns: PrincipalCli): void {
  cli = fns;
}

const api = (method: string, path: string, body?: any, options?: any): Promise<any> =>
  cli.api(method, path, body, options);
const b64url = (bytes: Uint8Array): string => cli.b64url(bytes);
const privKeyPath = (agentId: string, keysDir: string): string => cli.privKeyPath(agentId, keysDir);
const pubKeyPath = (agentId: string, keysDir: string): string => cli.pubKeyPath(agentId, keysDir);
const relativeTime = (iso: string | null | undefined): string => cli.relativeTime(iso);
const resolveOpsPort = (opts: { opsPort?: string | number; port?: string | number }): number =>
  cli.resolveOpsPort(opts);
const resolveAgentHomeTarget = (opts: { port?: string | number; opsPort?: string | number; dataDir?: string }): { httpPort: number; opsPort: number } =>
  cli.resolveAgentHomeTarget(opts);

const PRINCIPAL_OPS_TIMEOUT_MS = 10_000;

/** The four operator verbs a command reports under. */
type Verb = "enable" | "disable" | "promote" | "recheck";

/**
 * The line for a refusal pair that proves no write was made: fixed local text
 * per code, no server-supplied text (no remedy string, no detail, no
 * configuration value). `enable`'s `401 authentication required` adds a second
 * line, the self-lockout remedy. It sets the exit code and returns; the caller
 * returns too.
 */
function printKnownNoWrite(verb: Verb, id: string, instance: string, status: number, code: string): void {
  const subject = status === 404 && code === "agent_not_found" ? `no principal ${id} on ${instance}` : code;
  console.error(`Error: ${verb} refused for ${id} on ${instance}: ${subject}; no change was made`);
  if (verb === "enable" && status === 401) {
    console.error("A deactivated principal cannot re-enable itself; run enable as a different eligible administrator.");
  }
  process.exitCode = 1;
}

/** What the CLI observed, in a fixed vocabulary; a code only from the known list. */
function observedOf(result: AgentAdminMutationPostResult): string {
  if (result.kind === "typed_error") {
    return isServerRefusalCode(result.code)
      ? `HTTP ${result.status} ${result.code}`
      : `HTTP ${result.status}, unrecognized code`;
  }
  if (result.kind === "untyped_status" || result.kind === "redirect") {
    return `HTTP ${result.status}, unrecognized code`;
  }
  if (result.kind === "transport_error") {
    return result.reason === "TimeoutError" || result.reason === "AbortError" ? "timeout" : "connection failed";
  }
  if (result.kind === "not_sent") return "refused before it was sent";
  return "malformed success response";
}

/** The instance a recovery command must address: the served origin, or the local ops port. */
type RecoveryHint = { readonly remote: boolean; readonly target: string };

/** One shell-safe argument for a printed command. */
function shellArg(value: string): string {
  return /^[A-Za-z0-9._:@/+-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The printed recheck command for the instance that answered. `--` separates
 * the positional id from the options, so an id beginning with `-` is not read
 * as an option. A remote target keeps the explicit-credential rule: the
 * password is a placeholder, never the value this process holds.
 */
function recheckCommandFor(id: string, hint: RecoveryHint): string {
  const flags = hint.remote
    ? `--instance ${shellArg(hint.target)} --admin-pass '<password>'`
    : `--ops-port ${hint.target}`;
  return `flair principal recheck ${flags} -- ${shellArg(id)}`;
}

/**
 * The line for an answer that is not a success, a proven refusal, a guard
 * refusal or a write verb's untyped 404/405: no success banner, no retry, and
 * for a write verb a recheck command whose flags select the instance that
 * answered. A recheck that could not be confirmed says to retry it, and does
 * not point back at itself as if it were a different action.
 */
function printUnconfirmed(verb: Verb, id: string, instance: string, observed: string, hint: RecoveryHint): void {
  if (verb === "recheck") {
    console.error(
      `Error: outcome not confirmed for ${id} on ${instance} (${observed}); retry the recheck, or inspect the principal on ${instance} directly.`,
    );
  } else {
    console.error(
      `Error: outcome not confirmed for ${id} on ${instance} (${observed}); check it with: ${recheckCommandFor(id, hint)}`,
    );
  }
  process.exitCode = 1;
}

/**
 * The destination guard refused the command POST before transmitting it: its
 * own bounded line, never "connection failed". On the local path this can
 * follow the configuration request, which was sent.
 */
function printNotSent(verb: Verb, id: string, instance: string): void {
  console.error(
    `Error: ${verb} for ${id} on ${instance} was refused before sending: the destination guard refused the command request before transmitting it.`,
  );
  process.exitCode = 1;
}

/**
 * The destination and credential of one state command. `--instance` (else
 * FLAIR_URL, when `--ops-port` is absent) selects a remote served origin, its
 * port preserved and its ops API derived as `flair mcp enable` derives it; a
 * remote target takes its credential from `--admin-pass` or
 * `--admin-pass-file` only, never FLAIR_ADMIN_PASS or ~/.flair/admin-pass.
 * Without one, the ops port names a local Harper instance whose served HTTP
 * port the caller proves with `proveLocalInstancePair`. Promotion passes
 * allowRemote: false and always takes the local path.
 */
type AdminDestination =
  | { kind: "remote"; opsUrl: string; httpUrl: string; adminPass: string; adminUser: string }
  | { kind: "local"; opsUrl: string; opsPort: number; adminPass: string; adminUser: string }
  | { kind: "refused" };

function resolveAdminDestination(
  opts: { instance?: string; adminPass?: string; adminUser?: string; opsPort?: string | number },
  action: string,
  { allowRemote = true }: { allowRemote?: boolean } = {},
): AdminDestination {
  // Match `mcp enable`: --instance wins, then FLAIR_URL, which an explicit
  // --ops-port overrides. Neither of the older FLAIR_TARGET / FLAIR_OPS_TARGET
  // variables selects this admin destination. A command that writes only
  // through the local pair passes allowRemote: false and ignores both.
  const ambient = opts.opsPort === undefined ? process.env.FLAIR_URL : undefined;
  const instance = allowRemote ? (opts.instance ?? ambient) : undefined;
  if (allowRemote && opts.instance !== undefined && !opts.instance.trim()) {
    console.error("Error: --instance is empty. Pass the target instance URL or omit the flag for a local operation.");
    process.exitCode = 1;
    return { kind: "refused" };
  }
  const adminUser = resolveAdminUser(opts.adminUser);
  if (instance) {
    const targetText = instance.includes("://") ? instance : `https://${instance}`;
    let httpUrl: string;
    let opsUrl: string;
    try {
      const target = new URL(targetText);
      if (!(["http:", "https:"].includes(target.protocol) && target.hostname && !target.username && !target.password)) {
        throw new Error("invalid target");
      }
      // mcp enable resolves the served instance to the ops API on its host.
      // Parse the result too: resolveOpsUrl preserves a malformed input as a
      // string for its own caller's error path.
      opsUrl = resolveOpsUrl(instance);
      const ops = new URL(opsUrl);
      if (!["http:", "https:"].includes(ops.protocol) || !ops.hostname) throw new Error("invalid ops URL");
      httpUrl = target.origin;
    } catch {
      // Show only a redacted http(s) URL: other schemes can keep credential-looking text in an opaque path.
      let shown = "<unparseable URL>";
      try { if (["http:", "https:"].includes(new URL(targetText).protocol)) shown = redactUrl(targetText); } catch { /* placeholder */ }
      console.error(`Error: invalid --instance target ${shown}. Pass a valid http(s) Flair instance URL and check its operations API address.`);
      process.exitCode = 1;
      return { kind: "refused" };
    }
    // A local env/file credential must never silently cross to another host.
    const adminPass = resolveLocalAdminPass(opts.adminPass, true);
    if (!adminPass) {
      console.error("Error: --admin-pass <pass> is required for a remote --instance. Pass that instance's own admin password explicitly; FLAIR_ADMIN_PASS and ~/.flair/admin-pass are local credentials.");
      process.exitCode = 1;
      return { kind: "refused" };
    }
    return { kind: "remote", httpUrl, opsUrl, adminPass, adminUser };
  }
  const opsPort = resolveOpsPort(opts);
  const adminPass = opts.adminPass ?? process.env.FLAIR_ADMIN_PASS;
  if (!adminPass) {
    console.error(`Error: --admin-pass or FLAIR_ADMIN_PASS required for a local ${action}.`);
    process.exitCode = 1;
    return { kind: "refused" };
  }
  return { kind: "local", opsPort, opsUrl: resolveOpsUrl(opsPort), adminPass, adminUser };
}

/**
 * The served origin of the local instance whose ops port this is, or null after
 * one bounded refusal line. The refusal names the selected ops port, and no
 * value from the configuration answer and no per-pair detail.
 */
async function proveLocalServedOrigin(
  opsPort: number,
  adminUser: string,
  adminPass: string,
  refusal: string,
): Promise<string | null> {
  const auth = `Basic ${Buffer.from(`${adminUser}:${adminPass}`).toString("base64")}`;
  const pair = await proveLocalInstancePair(opsPort, auth);
  if (pair.kind !== "proven") {
    console.error(
      `Error: could not prove that the operations endpoint on ${opsPort} belongs to one local Flair instance; ` +
        `refusing to ${refusal} before any write. Run flair doctor to check this instance.`,
    );
    process.exitCode = 1;
    return null;
  }
  return `http://127.0.0.1:${pair.httpPort}`;
}

/** Only a principal that exists, a confirmed update for it, and a read-back of the requested status are success. */
async function setPrincipalStatus(id: string, status: "active" | "deactivated", opts: {
  instance?: string; adminPass?: string; adminUser?: string; opsPort?: string | number;
}): Promise<void> {
  const action = status === "active" ? "enable" : "disable";
  const destination = resolveAdminDestination(opts, `${action} of a principal`);
  if (destination.kind === "refused") return;
  const { adminPass, adminUser } = destination;
  const remote = destination.kind === "remote";
  const opsUrl = destination.opsUrl;
  const auth = `Basic ${Buffer.from(`${adminUser}:${adminPass}`).toString("base64")}`;

  // ── Today's operations-API sequence, kept ONLY for R3's one-time fallback ──
  // (disable on a server that answers the command with an untyped 404/405).
  // Used once, never replayed, and reports success only after a confirmed
  // read-back.
  const opsSend = async (body: Record<string, unknown>): Promise<{ kind: "response"; res: Response } | { kind: "failed" }> => {
    try {
      return {
        kind: "response",
        res: await fetch(opsUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: auth },
          body: JSON.stringify(body),
          redirect: "manual",
          signal: AbortSignal.timeout(PRINCIPAL_OPS_TIMEOUT_MS),
        }),
      };
    } catch {
      return { kind: "failed" };
    }
  };

  /** A row read through the operations API: a recognized status, absence, or no evidence. */
  type RowRead =
    | { kind: "found"; status: "active" | "deactivated" }
    /**
     * One matching row whose status is omitted or null. Under
     * src/lib/principal-status.ts an omitted status is active and an explicit
     * null is deactivated; the fallback accepts both for the compatibility
     * update.
     */
    | { kind: "legacy" }
    | { kind: "absent" }
    | { kind: "unverified" };

  const readPrincipal = async (): Promise<RowRead> => {
    const sent = await opsSend({
      operation: "search_by_value", database: "flair", table: "Agent",
      search_attribute: "id", search_type: "equals", search_value: id,
      get_attributes: ["id", "status"],
    });
    if (sent.kind === "failed") return { kind: "unverified" };
    if (sent.res.status < 200 || sent.res.status >= 300) return { kind: "unverified" };
    let rows: unknown;
    try { rows = await sent.res.json(); } catch { return { kind: "unverified" }; }
    if (!Array.isArray(rows)) return { kind: "unverified" };
    if (rows.length === 0) return { kind: "absent" };
    if (rows.length !== 1) return { kind: "unverified" };
    const row = rows[0] as { id?: unknown; status?: unknown };
    if (row?.id !== id) return { kind: "unverified" };
    const rawStatus = row.status;
    if (rawStatus === "active" || rawStatus === "deactivated") return { kind: "found", status: rawStatus };
    // A missing or null status (the pre-#2378 legacy shape) proceeds to the
    // update. Any other value is unverified.
    if (rawStatus === undefined || rawStatus === null) return { kind: "legacy" };
    return { kind: "unverified" };
  };

  /**
   * R3: the one-time operations-API fallback, taken when the served origin
   * answers the command with a completed untyped 404/405. Every path prints one
   * warning that states what happened, and only a read-back of `deactivated`
   * exits 0.
   */
  const legacyDeactivate = async (servedOrigin: string, routeStatus: number): Promise<void> => {
    const outcome = (text: string, detail?: string): void => {
      console.error(
        `warning: ${servedOrigin} answered the AgentAdminMutation command with an untyped HTTP ${routeStatus}; ` +
          `fell back to the operations API without the server's Agent write lock: ${text}`,
      );
      if (detail) console.error(detail);
      process.exitCode = text === "deactivation written and confirmed" ? 0 : 1;
    };

    const before = await readPrincipal();
    if (before.kind === "absent") return outcome("no update attempted (lookup failed)", `no principal ${id} on ${servedOrigin}`);
    if (before.kind === "unverified") return outcome("no update attempted (lookup failed)");

    const sent = await opsSend({
      operation: "update", database: "flair", table: "Agent",
      records: [{ id, status: "deactivated", updatedAt: new Date().toISOString() }],
    });
    if (sent.kind === "failed") return outcome("write attempted, not confirmed");
    if (sent.res.status < 200 || sent.res.status >= 300) return outcome("write attempted, not confirmed");
    let updateBody: unknown;
    try { updateBody = await sent.res.json(); } catch { updateBody = null; }
    // The same strict acknowledgement the endpoint requires: the coercive
    // helper alone accepts contradictory or malformed arrays.
    if (!strictUpdateAcknowledgement(updateBody, id)) return outcome("write attempted, not confirmed");

    const after = await readPrincipal();
    if (after.kind !== "found") return outcome("write attempted, not confirmed");
    if (after.status !== "deactivated") {
      return outcome("write attempted, not confirmed", `stored status is ${after.status}`);
    }
    return outcome("deactivation written and confirmed");
  };

  // ── The server-side command ──────────────────────────────────────────────
  let httpUrl: string;
  if (destination.kind === "remote") {
    // The supplied served origin, port preserved.
    httpUrl = destination.httpUrl;
  } else {
    // A local target must be one proven instance: the ops configuration names
    // the served HTTP port, and both ports belong to one Harper process.
    const proven = await proveLocalServedOrigin(destination.opsPort, adminUser, adminPass, `${action} the principal`);
    if (proven === null) return;
    httpUrl = proven;
  }

  const verb: Verb = status === "active" ? "enable" : "disable";
  const hint: RecoveryHint = destination.kind === "remote"
    ? { remote: true, target: httpUrl }
    : { remote: false, target: String(destination.opsPort) };
  const command = { op: "status", id, status } as const;
  const result = await postAgentAdminMutation({ httpUrl, opsUrl, adminUser, adminPass, command });

  if (result.kind === "ok") {
    const verdict = verifyAgentAdminMutationBody(result.body, command);
    if (verdict.ok === false) return printUnconfirmed(verb, id, httpUrl, "malformed success response", hint);
    const storedStatus = String(verdict.stored.status);
    console.log(`✅ Principal '${id}' ${status === "active" ? "activated" : "deactivated"} (stored status: ${storedStatus})`);
    return;
  }

  if (result.kind === "typed_error") {
    if (isKnownNoWrite("status", result.status, result.code)) {
      return printKnownNoWrite(verb, id, httpUrl, result.status, result.code);
    }
    return printUnconfirmed(verb, id, httpUrl, observedOf(result), hint);
  }

  if (result.kind === "untyped_status" && (result.status === 404 || result.status === 405)) {
    if (status === "deactivated") return await legacyDeactivate(httpUrl, result.status);
    console.error(
      `Error: ${httpUrl} answered the AgentAdminMutation command with an untyped HTTP ${result.status}, and this CLI ` +
        `enables a principal only through that command. Upgrade the instance if it does not serve the command, then retry; ` +
        `check the principal's status first.`,
    );
    process.exitCode = 1;
    return;
  }

  if (result.kind === "not_sent") return printNotSent(verb, id, httpUrl);

  // Every other answer: no success banner and no retry, one fixed message.
  printUnconfirmed(verb, id, httpUrl, observedOf(result), hint);
}

/** Both state verbs accept the same target and admin credentials. */
function registerPrincipalStatusCommand(command: Command, status: "active" | "deactivated"): void {
  addAdminPassOptions(command, "Admin password; required explicitly for a remote --instance")
    .option("--admin-user <name>", "Admin username for Basic auth (env: FLAIR_ADMIN_USER; default: admin)")
    .option("--ops-port <port>", "Harper operations API port (local target)")
    .option("--instance <url>", "Remote Flair instance (else FLAIR_URL when --ops-port is absent); its ops API is derived as in mcp enable")
    .action(async (id: string, opts) => setPrincipalStatus(id, status, opts));
}

// ─── flair principal ─────────────────────────────────────────────────────────
// 1.0 identity management. The Principal model extends Agent — this is the
// preferred CLI surface for managing identities going forward.

/**
 * The exact `role` value that denotes a flair administrator, and the predicate
 * that reads it.
 *
 * DUPLICATED FROM resources/agent-admin.ts on purpose — the same deliberate
 * copy as the federation crypto helpers above: src/cli.ts must not import from
 * resources/, because those imports don't survive npm packaging. The two must
 * stay in sync.
 *
 * flair#941: `role` is the authority and `admin` is its mirror. The CLI used to
 * both write and display ONLY the mirror, so `principal add --admin` created a
 * principal the gate refuses and `principal show` printed "admin: yes" for it.
 */
const ADMIN_ROLE = "admin";
export function agentRecordIsAdmin(record: any): boolean {
  return record?.role === ADMIN_ROLE;
}

/** Register the `flair principal` command group (flair#1632). */
export function register(program: Command): void {

  const principal = program.command("principal").description("Manage principals (humans and agents)");

  addAdminPassOptions(
    principal
      .command("add <id>")
      .description("Create a new principal")
      .option("--kind <kind>", "Principal kind: human or agent", "agent")
      .option("--name <name>", "Display name (defaults to id)")
      .option("--admin", "Grant admin privileges")
      .option("--trust <tier>", "Default trust tier: endorsed, corroborated, or unverified")
      .option("--runtime <runtime>", "Runtime: openclaw, claude-code, headless, external")
      .option("--port <port>", "Harper HTTP port"),
    "Admin password for registration",
  )
    .option("--admin-user <name>", "Admin username for Basic auth (env: FLAIR_ADMIN_USER; default: admin)")
    .option("--keys-dir <dir>", "Directory for Ed25519 keys")
    .option("--ops-port <port>", "Harper operations API port")
    .action(async (id: string, opts) => {
      // flair#2359 — the ONE shared agent-ID rule, before any key file is
      // written or any insert is attempted. The upsert below writes the row
      // through the operations API, so the Agent resource's own guard never
      // runs on it.
      if (!isValidAgentId(id)) {
        console.error(`Error: ${invalidAgentIdMessage(id)}`);
        process.exit(1);
      }
      // flair#2084 — the kind is "agent" or "human", checked before any key
      // file is written or any insert is attempted.
      if (!isActingPrincipalKind(opts.kind ?? "agent")) {
        console.error(`Error: ${invalidAgentKindMessage(opts.kind)}`);
        process.exit(1);
      }
      // flair#2474 — pair the ops port and the HTTP port. `principal add` reads
      // the stored home through the ops API and sends its guarded write-back to
      // the Agent RESOURCE on the HTTP port; resolving the two INDEPENDENTLY
      // would let `--ops-port` name one instance and `--port` another, so the
      // home is read from the first and written to the second. A target the
      // configured pair contradicts, or one with a single port named and no
      // complete configured pair, is refused by name (`ambiguous_instance_target`)
      // BEFORE any key file is written or any insert attempted. Two named ports
      // that match neither side of the configured pair are used as given, without
      // verification (see resolveAgentHomeTarget).
      let target: { httpPort: number; opsPort: number };
      try {
        target = resolveAgentHomeTarget(opts);
      } catch (err: any) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }
      const opsPort = target.opsPort;
      const keysDir: string = opts.keysDir ?? defaultKeysDir();
      const adminUser = resolveAdminUser(opts.adminUser);
      const kind: string = opts.kind ?? "agent";
      const name: string = opts.name ?? id;
      const isAdmin: boolean = opts.admin ?? false;
      const trustTier: string = opts.trust ?? (isAdmin ? "endorsed" : "unverified");
      const runtime: string | undefined = opts.runtime;

      let adminPass: string | undefined;
      try {
        adminPass = resolveLocalAdminPass(opts.adminPass);
      } catch (err: any) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }

      if (!adminPass) {
        console.error(
          "Error: --admin-pass or FLAIR_ADMIN_PASS required (or ensure ~/.flair/admin-pass exists, " +
          "created by `flair init`)"
        );
        process.exit(1);
      }

      // flair#3452 — the stored row is read and classified BEFORE any key file
      // is written: a row whose stored kind may not act is refused before a key
      // is generated or a row inserted, so this command leaves no fresh keypair
      // behind. An unreadable read refuses too: no evidence is not "no row".
      const auth = `Basic ${Buffer.from(`${adminUser}:${adminPass}`).toString("base64")}`;

      // flair#2433 / flair#2473 — the HOME ASSIGNMENT on a create is THIS
      // instance's federation id, resolved through the one shared rule, and it
      // rides on the `insert` itself — so a row created at write time carries it,
      // even one deleted since this read. That assignment is CREATE-ONLY: an
      // insert over a row that already exists is SKIPPED by Harper, so this insert
      // does not replace a stored home (other fields of an existing row may still
      // be updated by the write-back below). A row with a home that DIFFERS from
      // this instance's is refused with `originator_instance_immutable` when this
      // command's reads or the resource's reads see it; an insert the operations
      // API reports neither inserted nor skipped is a failure, not a success. A
      // failed read is UNREADABLE, not "no home", and refused.
      const opsUrl = `http://127.0.0.1:${opsPort}/`;
      // The instance's HTTP port, where the Agent RESOURCE lives. The write-back
      // goes to the resource (a guarded REST PATCH), not the raw ops API, so it
      // runs in an owned transaction (flair#2473). `target` pairs this with the
      // ops port above (flair#2474).
      const httpUrl = `http://127.0.0.1:${target.httpPort}/`;
      const home = await resolveTargetInstanceId(agentHomeEndpoint(opsPort, adminUser, adminPass));
      const storedRow = await readStoredAgentRow({ opsUrl, authHeader: auth, id });
      if (storedRow.state === "unreadable") {
        console.error(`Error: could not read agent '${id}' before writing it (${storedRow.reason}); no key or row was written.`);
        process.exit(1);
      }
      if (storedRow.state === "found" && storedRow.kindRefusal !== null) {
        console.error(`Error: principal '${id}' has a stored kind that may not act (${storedRow.kindRefusal}); no key or row was written.`);
        process.exit(1);
      }
      const existingHome: StoredAgentHomeRead = storedRow.state === "absent"
        ? { state: "absent" }
        : { state: "found", home: typeof storedRow.row.originatorInstanceId === "string" && storedRow.row.originatorInstanceId.length > 0 ? storedRow.row.originatorInstanceId : null };
      const homePlan = planAgentHomeWrite(existingHome, home, id);
      if (homePlan.refuse) {
        console.error(`Error: ${homePlan.message}`);
        process.exit(1);
      }

      // Reuse an existing seed or create one for either kind and derive its public key.
      const privPath = privKeyPath(id, keysDir);
      const pubPath = pubKeyPath(id, keysDir);
      let pubKeyB64url: string;

      try {
        ensureAgentKeysDir(keysDir);
        const keyFile = readOrCreateAgentKey(privPath, () => {
          const kp = nacl.sign.keyPair();
          return Buffer.from(kp.secretKey.slice(0, 32));
        });
        const kp = nacl.sign.keyPair.fromSeed(new Uint8Array(keyFile.bytes));
        pubKeyB64url = b64url(kp.publicKey);
        if (keyFile.created) {
          writeFileSync(pubPath, Buffer.from(kp.publicKey));
          console.log(`Keypair written: ${privPath}`);
        } else {
          console.log(`Reusing existing key: ${privPath}`);
        }
      } catch (err: unknown) {
        console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      }

      const record: Record<string, unknown> = {
        id,
        name,
        displayName: name,
        kind,
        type: kind === "human" ? "human" : "agent",
        status: "active",
        publicKey: pubKeyB64url,
        defaultTrustTier: trustTier,
        // flair#941 — write BOTH. This is an ops-API upsert, so the Agent
        // resource's reconciliation never runs; writing only the `admin` mirror
        // is what made `--admin` a no-op at the gate for every principal this
        // command has ever created.
        role: isAdmin ? ADMIN_ROLE : "agent",
        admin: isAdmin,
        runtime: runtime ?? null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      // 1) Create-only. The home rides on THIS insert (so a row the insert
      //    creates at write time carries it); over an existing row the insert is
      //    skipped and the stored home stands.
      const createRecord = { ...record, originatorInstanceId: home };
      const createRes = await fetch(opsUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: auth },
        body: JSON.stringify({ operation: "insert", database: "flair", table: "Agent", records: [createRecord] }),
      });
      if (!createRes.ok) {
        const text = await createRes.text().catch(() => "");
        console.error(`Error: ${createRes.status} ${text}`);
        process.exit(1);
      }
      const createBody = (await createRes.json().catch(() => null)) as
        | { inserted_hashes?: unknown[]; skipped_hashes?: unknown[] }
        | null;
      const inserted = Array.isArray(createBody?.inserted_hashes) && createBody.inserted_hashes.map(String).includes(id);
      const createSkipped = Array.isArray(createBody?.skipped_hashes) && createBody.skipped_hashes.map(String).includes(id);
      if (!inserted) {
        if (!createSkipped) {
          console.error(
            `Error: the create for principal '${id}' was not confirmed by the operations API (${JSON.stringify(createBody)}); no row is known to have been written.`,
          );
          process.exit(1);
        }
        // The row already exists — the one this read found, or one that APPEARED
        // since. Its stored home STANDS. Re-read it now: a row this re-read sees
        // with a home that differs from this instance's is refused here, before
        // any write-back; an unreadable re-read is refused too.
        const liveHome = await readStoredAgentHome({ opsUrl, authHeader: auth, id });
        const livePlan = planAgentHomeWrite(liveHome, home, id);
        if (livePlan.refuse) {
          console.error(`Error: ${livePlan.message}`);
          process.exit(1);
        }
        // Write back WITHOUT the home field, so THIS write does not change a
        // stored home; other fields are written when the write-back is admitted
        // and succeeds. The write goes to the Agent RESOURCE (a REST PATCH, never the
        // raw ops API): the resource runs it in a fresh owned transaction (the
        // request's transaction is detached), writes ONLY an allow-list of fields
        // (a home or a federation stamp in the body is never carried), STAGES it,
        // then re-reads the COMMITTED row and ABORTS — with
        // `originator_instance_immutable` if a non-empty string stored home differs from
        // the resolved local ID, or `agent_principal_write_back_no_row` if no row
        // is returned — so a differing stored home seen by those reads is not changed,
        // and a row they find deleted is not re-created (flair#2473). This write uses no
        // compare-and-set, so a change committed after that confirmation read and
        // before the commit is not seen: this narrows the race rather than closing
        // it (per-id serialization: flair#2478).
        const writeBackRes = await fetch(`${httpUrl}Agent/${encodeURIComponent(id)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json", Authorization: auth },
          body: JSON.stringify({ ...record, [AGENT_PRINCIPAL_WRITE_BACK_FIELD]: true }),
        });
        if (!writeBackRes.ok) {
          const body = (await writeBackRes.json().catch(() => null)) as { error?: unknown; message?: unknown } | null;
          if (body?.error === AGENT_HOME_IMMUTABLE_ERROR) {
            console.error(`Error: ${typeof body.message === "string" && body.message.length > 0 ? body.message : AGENT_HOME_IMMUTABLE_ERROR}`);
          } else if (body?.error === "surface_principal_dormant" || body?.error === "principal_policy_invalid") {
            // flair#2084 — the resource refused the write-back: the stored principal's kind may not act.
            console.error(`Error: principal '${id}' was not changed (${body.error}): ${typeof body.message === "string" ? body.message : ""}`);
          } else if (body?.error === AGENT_PRINCIPAL_WRITE_BACK_NO_ROW_ERROR) {
            console.error(
              `Error: the write-back for principal '${id}' was refused: could not confirm a stored agent row, so it was not changed and not re-created. Re-run 'flair principal add ${id}' to create it afresh.`,
            );
          } else {
            console.error(
              `Error: the write-back for principal '${id}' failed (${writeBackRes.status}${body?.message ? `: ${String(body.message)}` : ""}); no row is known to have been changed. Re-run 'flair principal add ${id}'.`,
            );
          }
          process.exit(1);
        }
      }

      console.log(`✅ Principal '${id}' created`);
      console.log(`   Kind:       ${kind}`);
      console.log(`   Trust:      ${trustTier}`);
      console.log(`   Admin:      ${isAdmin}`);
      if (runtime) console.log(`   Runtime:    ${runtime}`);
      console.log(`   Public key: ${pubKeyB64url}`);
      console.log(`   Private key: ${privPath}`);
    });

  addAdminPassOptions(
    principal
      .command("list")
      .description("List all principals")
      .option("--kind <kind>", "Filter by kind: human or agent"),
    "Admin password (or set FLAIR_ADMIN_PASS)",
  )
    .option("--admin-user <name>", "Admin username for Basic auth (env: FLAIR_ADMIN_USER; default: admin)")
    .option("--port <port>", "Harper HTTP port")
    .option("--ops-port <port>", "Harper operations API port")
    .option("--json", "Emit raw JSON array (also: pipe + FLAIR_OUTPUT=json)")
    .action(async (opts) => {
      const opsPort = resolveOpsPort(opts);
      const adminPass: string = opts.adminPass ?? process.env.FLAIR_ADMIN_PASS ?? "";
      if (!adminPass) {
        console.error(`${render.icons.error} --admin-pass or FLAIR_ADMIN_PASS required`);
        process.exit(1);
      }

      const auth = `Basic ${Buffer.from(`${resolveAdminUser(opts.adminUser)}:${adminPass}`).toString("base64")}`;
      const conditions = opts.kind
        ? [{ search_attribute: "kind", search_type: "equals", search_value: opts.kind }]
        : [{ search_attribute: "id", search_type: "starts_with", search_value: "" }];
      const res = await fetch(`http://127.0.0.1:${opsPort}/`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: auth },
        body: JSON.stringify({
          operation: "search_by_conditions",
          schema: "flair",
          table: "Agent",
          operator: "and",
          conditions,
          // Read rows as stored. A `get_attributes` projection materialises an
          // absent column as an explicit `null` (Harper), which the `status`
          // column would then read as deactivated; the raw row omits the key, so
          // the absent-versus-null distinction the auth gate makes survives
          // here (flair#2378). `role` — the authority behind admin, flair#941 —
          // is read from the same unprojected row.
        }),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        console.error(`${render.icons.error} ${res.status} ${text}`);
        process.exit(1);
      }

      const records = await res.json() as any[];
      records.sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
      const mode = render.resolveOutputMode(opts);
      if (mode === "json") {
        console.log(render.asJSON(records));
        return;
      }
      if (records.length === 0) {
        console.log(`${render.icons.info} ${render.wrap(render.c.dim, "no principals")}`);
        return;
      }
      console.log(`${render.wrap(render.c.bold, String(records.length))} principals${opts.kind ? ` ${render.wrap(render.c.dim, `(kind=${opts.kind})`)}` : ""}\n`);
      const cols: render.TableColumn[] = [
        { label: "id", key: "id", format: (v) => render.wrap(render.c.bold, String(v ?? "—")) },
        {
          label: "kind",
          key: "kind",
          format: (v) => {
            const k = String(v ?? "agent");
            return render.wrap(k === "human" ? render.c.cyan : render.c.magenta, k);
          },
        },
        { label: "trust", key: "defaultTrustTier", format: (v) => String(v ?? "—") },
        {
          label: "admin",
          key: "admin",
          // Report the status the gate will apply, and flag a record whose two
          // fields disagree rather than picking a side silently (flair#941).
          format: (_v, row) => {
            const isAdmin = agentRecordIsAdmin(row);
            const mismatch = isAdmin !== (row.admin === true);
            const base = isAdmin ? render.wrap(render.c.red, "yes") : render.wrap(render.c.dim, "no");
            return mismatch ? `${base} ${render.wrap(render.c.yellow, "(!)")}` : base;
          },
        },
        {
          label: "status",
          key: "status",
          // Report what the gate applies (isPrincipalDeactivated, flair#2378):
          // an explicit null status is deactivated, an absent status is active.
          format: (_v, row) => {
            const s = isPrincipalDeactivated(row) ? String(row.status ?? "deactivated") : "active";
            const color = s === "active" ? render.c.green : s === "disabled" ? render.c.red : render.c.yellow;
            return render.wrap(color, s);
          },
        },
        { label: "runtime", key: "runtime", format: (v) => String(v ?? "—") },
        { label: "created", key: "createdAt", format: (v) => render.wrap(render.c.dim, v ? String(v).slice(0, 10) : "—") },
      ];
      console.log(render.table(cols, records as Array<Record<string, unknown>>));
    });

  principal
    .command("show <id>")
    .description("Show principal details")
    .option("--json", "Emit raw JSON response (also: pipe + FLAIR_OUTPUT=json)")
    .action(async (id: string, opts) => {
      const result = await api("GET", `/Agent/${encodeRecordId(id)}`);
      const mode = render.resolveOutputMode(opts);
      if (mode === "json") {
        console.log(render.asJSON(result));
        return;
      }
      if (!result || (typeof result === "object" && !result.id)) {
        console.log(`${render.icons.info} ${render.wrap(render.c.dim, `no principal ${id}`)}`);
        return;
      }
      console.log(render.wrap(render.c.bold, String(result.id)));
      if (result.name) console.log(render.kv("name", String(result.name)));
      if (result.kind) console.log(render.kv("kind", render.wrap(result.kind === "human" ? render.c.cyan : render.c.magenta, String(result.kind))));
      // Report what the gate applies (isPrincipalDeactivated, flair#2378): an
      // explicit null `status` is deactivated; an absent one is active.
      const shownStatus = isPrincipalDeactivated(result) ? String(result.status ?? "deactivated") : "active";
      const statusColor = shownStatus === "active" ? render.c.green : shownStatus === "disabled" ? render.c.red : render.c.yellow;
      console.log(render.kv("status", render.wrap(statusColor, shownStatus)));
      if (result.defaultTrustTier) console.log(render.kv("trust tier", String(result.defaultTrustTier)));
      // flair#941 — read the authority, not the mirror, and say so when the two
      // disagree (only reachable via a raw table write).
      if (agentRecordIsAdmin(result)) console.log(render.kv("admin", render.wrap(render.c.red, "yes")));
      if (agentRecordIsAdmin(result) !== (result.admin === true)) {
        console.log(render.kv("admin", render.wrap(render.c.yellow, `record is inconsistent (role=${result.role ?? "unset"}, admin=${result.admin ?? "unset"}) — re-issue the grant to repair`)));
      }
      if (result.runtime) console.log(render.kv("runtime", String(result.runtime)));
      if (result.email) console.log(render.kv("email", String(result.email)));
      if (result.publicKey) console.log(render.kv("publicKey", render.wrap(render.c.dim, String(result.publicKey))));
      if (result.createdAt) console.log(render.kv("created", `${render.relativeTime(result.createdAt)} ${render.wrap(render.c.dim, `(${result.createdAt})`)}`));
      if (result.updatedAt && result.updatedAt !== result.createdAt) {
        console.log(render.kv("updated", `${render.relativeTime(result.updatedAt)} ${render.wrap(render.c.dim, `(${result.updatedAt})`)}`));
      }
    });

  registerPrincipalStatusCommand(
    principal.command("disable <id>").description("Deactivate a principal (revokes access, preserves data)"),
    "deactivated",
  );
  registerPrincipalStatusCommand(
    principal.command("enable <id>").description("Reactivate a principal"),
    "active",
  );

  addAdminPassOptions(principal.command("promote <id> <tier>").description("Change a principal's trust tier (endorsed, corroborated, unverified)"), "Admin password")
    .option("--admin-user <name>", "Admin username for Basic auth (env: FLAIR_ADMIN_USER; default: admin)")
    .option("--ops-port <port>", "Harper operations API port")
    .action(async (id: string, tier: string, opts) => {
      const validTiers = ["endorsed", "corroborated", "unverified"] as const;
      if (!(validTiers as readonly string[]).includes(tier)) {
        console.error(`Error: tier must be one of: ${validTiers.join(", ")}`);
        process.exitCode = 1;
        return;
      }

      // Promotion writes only through the local instance's proven pair.
      const destination = resolveAdminDestination(opts, "promotion of a principal", { allowRemote: false });
      if (destination.kind !== "local") return;
      const { opsPort, adminUser, adminPass } = destination;
      const httpUrl = await proveLocalServedOrigin(opsPort, adminUser, adminPass, "promote the principal");
      if (httpUrl === null) return;
      const opsUrl = `http://127.0.0.1:${opsPort}`;
      const hint: RecoveryHint = { remote: false, target: String(opsPort) };
      const command = { op: "promote", id, defaultTrustTier: tier as (typeof validTiers)[number] } as const;
      const result = await postAgentAdminMutation({ httpUrl, opsUrl, adminUser, adminPass, command });

      if (result.kind === "ok") {
        const verdict = verifyAgentAdminMutationBody(result.body, command);
        if (verdict.ok === false) return printUnconfirmed("promote", id, httpUrl, "malformed success response", hint);
        console.log(`✅ Principal '${id}' trust tier set to '${tier}'`);
        return;
      }
      if (result.kind === "typed_error") {
        if (isKnownNoWrite("promote", result.status, result.code)) {
          return printKnownNoWrite("promote", id, httpUrl, result.status, result.code);
        }
        return printUnconfirmed("promote", id, httpUrl, observedOf(result), hint);
      }
      if (result.kind === "untyped_status" && (result.status === 404 || result.status === 405)) {
        console.error(
          `Error: ${httpUrl} answered the AgentAdminMutation command with an untyped HTTP ${result.status}, and this CLI ` +
            `promotes a principal only through that command. Upgrade the instance if it does not serve the command, then retry.`,
        );
        process.exitCode = 1;
        return;
      }
      if (result.kind === "not_sent") return printNotSent("promote", id, httpUrl);
      printUnconfirmed("promote", id, httpUrl, observedOf(result), hint);
    });

  addAdminPassOptions(principal.command("recheck <id>").description("Clear an unknown-outcome write fence for a principal after reading its state"), "Admin password")
    .option("--admin-user <name>", "Admin username for Basic auth (env: FLAIR_ADMIN_USER; default: admin)")
    .option("--ops-port <port>", "Harper operations API port (local target)")
    .option("--instance <url>", "Remote Flair instance (else FLAIR_URL when --ops-port is absent); its ops API is derived as in mcp enable")
    .action(async (id: string, opts) => {
      const destination = resolveAdminDestination(opts, "recheck of a principal");
      if (destination.kind === "refused") return;
      const { adminUser, adminPass } = destination;
      const httpUrl = destination.kind === "remote"
        ? destination.httpUrl
        : await proveLocalServedOrigin(destination.opsPort, adminUser, adminPass, "recheck the principal");
      if (httpUrl === null) return;
      const opsUrl = destination.kind === "remote" ? destination.opsUrl : `http://127.0.0.1:${destination.opsPort}`;
      const hint: RecoveryHint = destination.kind === "remote"
        ? { remote: true, target: httpUrl }
        : { remote: false, target: String(destination.opsPort) };
      const command = { op: "recheck", id } as const;
      const result = await postAgentAdminMutation({ httpUrl, opsUrl, adminUser, adminPass, command });
      if (result.kind === "ok") {
        const verdict = verifyAgentAdminMutationBody(result.body, command);
        if (verdict.ok === false) return printUnconfirmed("recheck", id, httpUrl, "malformed success response", hint);
        const cleared = result.body.fence_cleared === true ? "yes" : "no";
        const storedStatus =
          verdict.stored.status === "active" || verdict.stored.status === "deactivated"
            ? verdict.stored.status
            : "unspecified";
        // Only a recognized stored tier is rendered: an unknown value is not echoed.
        const rawTier = verdict.stored.defaultTrustTier;
        const storedTier =
          rawTier === "endorsed" || rawTier === "corroborated" || rawTier === "unverified"
            ? rawTier
            : "unspecified";
        console.log(
          `✅ Principal '${id}' recheck complete (fence cleared: ${cleared}; stored status: ${storedStatus}; stored trust tier: ${storedTier})`,
        );
        return;
      }
      if (result.kind === "typed_error") {
        if (isKnownNoWrite("recheck", result.status, result.code)) {
          return printKnownNoWrite("recheck", id, httpUrl, result.status, result.code);
        }
        return printUnconfirmed("recheck", id, httpUrl, observedOf(result), hint);
      }
      if (result.kind === "not_sent") return printNotSent("recheck", id, httpUrl);
      printUnconfirmed("recheck", id, httpUrl, observedOf(result), hint);
    });

  // ── flair principal link / unlink / links (flair#2115) ─────────────────────
  //
  // link maps one IdP login to an existing principal; unlink revokes a mapping;
  // links lists the principal's current mappings.

  /**
   * The instance and admin credential these commands need: `--instance` (else
   * FLAIR_URL) names the target, and a REMOTE target gets no local-credential
   * fallback (`flair mcp enable`'s `--admin-pass` rule). The target policy is
   * enforced in src/lib/mcp-enable.ts before the first request; every refusal
   * here happens before any ops call too.
   */
  function mappingTarget(opts: any, command: string): { instance: string; adminUser: string; adminPass: string } {
    const instance: string | undefined = opts.instance ?? process.env.FLAIR_URL;
    if (!instance) {
      console.error(`Error: --instance is required (or set FLAIR_URL) — \`${command}\` operates on one specific instance.`);
      process.exit(1);
    }
    const adminPass = resolveLocalAdminPass(opts.adminPass, /* isRemoteTarget */ true);
    if (!adminPass) {
      console.error(
        "Error: --admin-pass <pass> is required for a REMOTE target " +
          "(the command authenticates to the target instance's operations API with it).\n" +
          "  FLAIR_ADMIN_PASS and ~/.flair/admin-pass are deliberately NOT used here: they are THIS machine's " +
          "local admin credentials, and sending them to another instance is how a local secret ends up on " +
          "someone else's Harper. Pass the target's own admin password explicitly.",
      );
      process.exit(1);
    }
    return { instance, adminUser: resolveAdminUser(opts.adminUser), adminPass };
  }

  const MAPPING_INSTANCE_OPTION = "--instance <url>";
  const MAPPING_INSTANCE_HELP = "Remote flair instance holding the mapping (else FLAIR_URL)";
  const MAPPING_TARGET_HELP =
    "Targets a REMOTE instance: --instance must be HTTPS, and an unparseable URL, localhost, a .local name, or a " +
    "loopback, unspecified, RFC1918, link-local or IPv6 unique-local address literal is refused before any request.";
  const MAPPING_ADMIN_PASS_HELP =
    "Admin password for the TARGET instance (required — FLAIR_ADMIN_PASS and ~/.flair/admin-pass are this " +
    "machine's local credentials and are never sent to a remote instance)";
  const MAPPING_ADMIN_USER_HELP = "Admin username for Basic auth (env: FLAIR_ADMIN_USER; default: admin)";

  addAdminPassOptions(
    principal
      .command("link <principal>")
      .description(
        "Map one IdP login to an existing principal on an already-enabled instance — the identity-mapping step " +
          "`flair mcp enable` runs, and nothing else. " + MAPPING_TARGET_HELP,
      )
      .option("--idp-subject <login>", "The login the identity provider reports for this person (GitHub: the username)")
      .option("--idp-provider <name>", "Upstream IdP provider", "github")
      .option(MAPPING_INSTANCE_OPTION, MAPPING_INSTANCE_HELP)
      .option("--replace", "Move a subject that is already mapped to a different principal"),
    MAPPING_ADMIN_PASS_HELP,
  )
    .option("--admin-user <name>", MAPPING_ADMIN_USER_HELP)
    .action(async (principalId: string, opts) => {
      if (!opts.idpSubject) {
        console.error("Error: --idp-subject <login> is required — it is the login the identity provider reports for this person.");
        process.exit(1);
      }
      const target = mappingTarget(opts, "flair principal link");
      try {
        const result = await linkPrincipalMapping({
          hostedOrigin: target.instance,
          adminUser: target.adminUser,
          adminPass: target.adminPass,
          principal: principalId,
          idpProvider: opts.idpProvider,
          idpSubject: opts.idpSubject,
          replace: Boolean(opts.replace),
        });
        for (const line of result.lines) console.log(line);
      } catch (err: any) {
        console.error(`Error: ${err?.message ?? err}`);
        process.exit(1);
      }
    });

  addAdminPassOptions(
    principal
      .command("unlink <principal>")
      .description(
        "Revoke one IdP login's mapping; success requires confirmed updates and no resolvable subject mapping on readback. " + MAPPING_TARGET_HELP,
      )
      .option("--idp-subject <login>", "The login the identity provider reports for this person (GitHub: the username)")
      .option("--idp-provider <name>", "Upstream IdP provider the mapping carries", "github")
      .option(MAPPING_INSTANCE_OPTION, MAPPING_INSTANCE_HELP),
    MAPPING_ADMIN_PASS_HELP,
  )
    .option("--admin-user <name>", MAPPING_ADMIN_USER_HELP)
    .action(async (principalId: string, opts) => {
      if (!opts.idpSubject) {
        console.error("Error: --idp-subject <login> is required — it is the login the identity provider reports for this person.");
        process.exit(1);
      }
      const target = mappingTarget(opts, "flair principal unlink");
      try {
        const result = await unlinkPrincipalMapping({
          hostedOrigin: target.instance,
          adminUser: target.adminUser,
          adminPass: target.adminPass,
          principal: principalId,
          idpProvider: opts.idpProvider,
          idpSubject: opts.idpSubject,
        });
        for (const line of result.lines) console.log(line);
      } catch (err: any) {
        console.error(`Error: ${err?.message ?? err}`);
        process.exit(1);
      }
    });

  addAdminPassOptions(
    principal
      .command("links <principal>")
      .description(
        "List a principal's current IdP mappings on an already-enabled instance. " + MAPPING_TARGET_HELP,
      )
      .option(MAPPING_INSTANCE_OPTION, MAPPING_INSTANCE_HELP),
    MAPPING_ADMIN_PASS_HELP,
  )
    .option("--admin-user <name>", MAPPING_ADMIN_USER_HELP)
    .action(async (principalId: string, opts) => {
      const target = mappingTarget(opts, "flair principal links");
      try {
        const result = await listPrincipalMappings({
          hostedOrigin: target.instance,
          adminUser: target.adminUser,
          adminPass: target.adminPass,
          principal: principalId,
        });
        for (const line of result.lines) console.log(line);
      } catch (err: any) {
        console.error(`Error: ${err?.message ?? err}`);
        process.exit(1);
      }
    });
}
