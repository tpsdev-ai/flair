/**
 * import.ts — extracted from src/cli.ts (flair#1636, epic #1618).
 *
 * `flair import`: restore an agent from an export file, writing its Soul and
 * Memory rows and reporting each refused, failed or unknown row.
 * Shared cli-locals stay in cli.ts and are injected via bindCli() before
 * register(); this module never imports src/cli.ts. Top-level imports only
 * (no require(), #1653). Compiled strictly via tsconfig.check.src.json.
 */
import { Command } from "commander";
import {
  addAdminPassOptions,
  adminPassSource,
  ApiHttpError,
  ApiRequestOutcomeUnknown,
  apiErrorRawBody,
  defaultKeysDir,
  resolveAdminUser,
} from "../lib/auth-resolve.js";
import {
  endCommandOnRefusal,
  instanceOpsFetcher,
  instanceTerminalRestRequest,
  type InstanceCredential,
  type InstanceEndpoints,
} from "../lib/instance-credential-send.js";
import { storedAgentKeyMatches } from "../lib/agent-public-key.js";
import { encodeRecordId } from "../lib/record-id-path.js";
import { invalidAgentIdMessage, isValidAgentId } from "../lib/agent-id-rule.js";
import { readStoredAgentRow } from "../lib/agent-home.js";
import { describeAgentKind } from "../lib/principal-kind.js";
import {
  checkCreationDestination,
  insertAgentViaAdminMutation,
  prepareAgentCreation,
  printCreationUnconfirmed,
  printCreationNotSent,
  printServerUpgradeRequired,
} from "../lib/agent-creation.js";
import { decodeEd25519SeedBytes, decodeExportedPrivateKey } from "../lib/agent-export-private-key.js";
import { instanceTargetFault } from "../lib/instance-target-form.js";
import { SOUL_SCOPE_FIELDS_REFUSAL, suppliesSoulScopeFields } from "../lib/soul-scope-fields.js";
import * as render from "../render.js";
import { existsSync, readFileSync } from "node:fs";
import { ensureAgentKeysDir, readOrCreateAgentKey, type AgentKeyFileContents } from "../lib/agent-key-file.js";
import nacl from "tweetnacl";

/** The fixed error names Flair's write guards return for a Soul or Memory
 *  write. A response body's `error` is displayed only when it is one of these;
 *  any other server-supplied text is not displayed by the import report. The
 *  writes also withhold the response body from the FLAIR_DEBUG HTTP-error
 *  line. */
const WRITE_GUARD_ERROR_NAMES = new Set([
  // Soul write guards (resources/Soul.ts, resources/soul-write-policy.ts).
  "soul_owner_required",
  "soul_scope_fields_not_writable",
  "soul_value_is_learned_content",
  "soul_write_requires_one_record",
  // Memory write guards (resources/Memory.ts and the guards it runs).
  "content_safety_violation",
  "derived_from_self",
  "embedding_unavailable",
  "id_target_mismatch",
  "invalid_durability",
  "invalid_expiry",
  "invalid_visibility",
  "invalid_visibility_for_durability",
  "memory_id_required",
  "owner_lookup_failed",
  "reembed_no_text",
  "reembed_row_changed",
  "skill_durability",
  "skill_lineage_tag_removed",
  "skill_metadata_duplicate_key",
  "skill_opt_out_not_boolean",
  "skill_source_not_durable",
  "skill_state_requires_delete",
  "skill_update_compensation_failed",
  "skill_update_not_closed",
  "skill_update_not_confirmed",
  "skill_update_unconfirmed",
  "skill_write_path",
  "storage_quota_exceeded",
  "stored_row_changed",
  "stored_row_lookup_failed",
  "stored_row_read_failed",
  "unresolved_request_target",
  "write_body_unreadable",
  "write_id_not_addressed",
]);

/** A recognised error name from a refused response body; undefined for any
 *  other server-supplied text, which the import report does not display. */
function responseErrorName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const body = JSON.parse(raw) as { error?: unknown };
    return typeof body?.error === "string" && WRITE_GUARD_ERROR_NAMES.has(body.error) ? body.error : undefined;
  } catch {
    return undefined;
  }
}

type RowWrite =
  | { kind: "imported" }
  | { kind: "failed"; status: number | undefined; error: string | undefined }
  | { kind: "unknown"; status: number | undefined; message: string };

/**
 * Write one imported row. Only a 2xx response counts as imported. A guard
 * refusal ends the command (`endCommandOnRefusal`), so no later row is tried.
 */
async function writeRow(
  endpoints: InstanceEndpoints,
  credential: InstanceCredential,
  table: "Soul" | "Memory",
  row: { id: string },
): Promise<RowWrite> {
  try {
    await endCommandOnRefusal(instanceTerminalRestRequest)(
      endpoints,
      credential,
      "PUT",
      `/${table}/${encodeRecordId(row.id)}`,
      row,
      { withholdResponseBodyDebug: true },
    );
    return { kind: "imported" };
  } catch (err) {
    if (err instanceof ApiRequestOutcomeUnknown) {
      return { kind: "unknown", status: err.status, message: err.message };
    }
    if (err instanceof ApiHttpError) {
      return { kind: "failed", status: err.status, error: responseErrorName(apiErrorRawBody(err)) };
    }
    // The shared sender parses a 2xx body as JSON; a 2xx body that is not JSON
    // still arrived as a successful write.
    if (err instanceof SyntaxError) return { kind: "imported" };
    return { kind: "failed", status: undefined, error: err instanceof Error ? err.message : String(err) };
  }
}

/** The per-row failure text: an HTTP status and a recognised error name, or
 *  the thrown error. Never the row's content. */
function failureText(row: { status: number | undefined; error: string | undefined }): string {
  if (row.status === undefined) return row.error ?? "no response";
  return `HTTP ${row.status}${row.error ? ` ${row.error}` : ""}`;
}

export type ImportCli = {
  b64url: (...args: any[]) => any;
  privKeyPath: (...args: any[]) => any;
  resolveEffectiveOpsUrl: (...args: any[]) => any;
  resolveHttpPort: (...args: any[]) => any;
  resolveOpsPort: (...args: any[]) => any;
};

let cli: ImportCli;

/** Bind the cli-locals this module depends on. */
export function bindCli(fns: ImportCli): void {
  cli = fns;
}

function b64url(...args: any[]): any {
  return cli.b64url(...args);
}

function privKeyPath(...args: any[]): any {
  return cli.privKeyPath(...args);
}

function resolveEffectiveOpsUrl(...args: any[]): any {
  return cli.resolveEffectiveOpsUrl(...args);
}

function resolveHttpPort(...args: any[]): any {
  return cli.resolveHttpPort(...args);
}

function resolveOpsPort(...args: any[]): any {
  return cli.resolveOpsPort(...args);
}

const INVALID_IMPORT_TARGET =
  "Error: invalid import URL. Give --url, and --ops-target or FLAIR_OPS_TARGET when set, as http://host:port or https://host:port, with no user name or password.";

/** A target this command refuses before it derives an endpoint from it. */
function importTargetRefused(raw: string): boolean {
  if (instanceTargetFault(raw) !== null) return true;
  let target: URL;
  try {
    target = new URL(raw.trim());
  } catch {
    return true;
  }
  return !["http:", "https:"].includes(target.protocol) || !target.hostname || target.username !== "" || target.password !== "";
}

export function register(program: Command): void {
// ─── flair import ────────────────────────────────────────────────────────────


addAdminPassOptions(
  program
    .command("import <path>")
    .description("Import an agent from an export file into this Flair instance")
    .option("--port <port>", "Harper HTTP port")
    .option("--ops-port <port>", "Harper operations API port")
    .option("--url <url>", "Flair base URL (overrides --port)")
    .option("--ops-target <url>", "Operations URL for destination validation (env: FLAIR_OPS_TARGET)"),
  "Admin password (or set FLAIR_ADMIN_PASS env)",
)
  .option("--admin-user <name>", "Admin username for Basic auth (env: FLAIR_ADMIN_USER; default: admin)")
  .option("--keys-dir <dir>", "Keys directory", defaultKeysDir())
  .action(async (importPath, opts) => {
    const givenOpsTarget: string | undefined = opts.opsTarget ?? (process.env.FLAIR_OPS_TARGET || undefined);
    if ((opts.url !== undefined && importTargetRefused(opts.url)) || (givenOpsTarget !== undefined && importTargetRefused(givenOpsTarget))) {
      console.error(INVALID_IMPORT_TARGET);
      process.exit(1);
    }
    const baseUrl: string = opts.url ?? `http://127.0.0.1:${resolveHttpPort(opts)}`;
    const opsPort = resolveOpsPort(opts);
    // Pair the operations endpoint with the import destination (#514).
    let seedOpsTarget: number | string;
    try {
      seedOpsTarget = resolveEffectiveOpsUrl({
        target: opts.url,
        opsTarget: givenOpsTarget,
        // Without --url the destination is this host's instance, named by the
        // typed --port: pair its operations endpoint too (flair#3672).
        ...(opts.url === undefined ? { port: opts.port, opsPort: opts.opsPort } : {}),
      }) ?? opsPort;
    } catch {
      console.error(INVALID_IMPORT_TARGET);
      process.exit(1);
    }
    const adminPass: string = opts.adminPass ?? process.env.FLAIR_ADMIN_PASS ?? "";
    if (!adminPass) { console.error("Error: --admin-pass, --admin-pass-file or FLAIR_ADMIN_PASS (local instance only) required"); process.exit(1); }

    if (!existsSync(importPath)) { console.error(`File not found: ${importPath}`); process.exit(1); }
    const data = JSON.parse(readFileSync(importPath, "utf-8"));

    if (data.type !== "agent-export") {
      console.error("Error: not an agent export file. Use 'flair restore' for full backups.");
      process.exit(1);
    }

    const agentId = data.agent?.id;
    // Only a missing agent.id (absent or null) means "no agent ID in export".
    // A supplied string, including the empty string, goes through the shared
    // rule below; a supplied non-string is refused just below.
    if (agentId === undefined || agentId === null) { console.error("Error: no agent ID in export"); process.exit(1); }
    // A present non-string id is refused before the shared rule: String(0) or
    // String(123) would itself match the rule, so the shared message would
    // wrongly say the id violates it. A type message states the actual refusal.
    if (typeof agentId !== "string") {
      console.error(`Error: agent id in export must be a string (got ${typeof agentId})`);
      process.exit(1);
    }
    // flair#2359 — the ONE agent-ID rule, before the keys directory is created
    // or any key file is written, and before any `fetch` call made by the command action.
    if (!isValidAgentId(agentId)) {
      console.error(`Error: ${invalidAgentIdMessage(agentId)}`);
      process.exit(1);
    }
    // flair#2084 — import registers an agent principal: an exported kind other
    // than absent or "agent" is refused here, before any key is prepared.
    const exportedKind: unknown = data.agent?.kind;
    if (exportedKind !== undefined && exportedKind !== "agent") {
      console.error(
        `Error: agent '${agentId}' was exported with kind ${describeAgentKind(exportedKind)}; import registers only an agent principal (kind absent or "agent"), ` +
        `and importing a human principal's export is not supported. Nothing was imported. ` +
        `\`flair principal add --kind human -- ${agentId}\` registers a human principal without importing the export's data.`,
      );
      process.exit(1);
    }

    let importedPrivateKey: Uint8Array | undefined;
    try {
      importedPrivateKey = decodeExportedPrivateKey(data.privateKey);
    } catch (err: unknown) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }

    console.log(`Importing agent '${agentId}'...`);

    const keysDir = opts.keysDir ?? defaultKeysDir();
    const privPath = privKeyPath(agentId, keysDir);

    // Import requires admin authorization. Stop on refusal without falling back to an agent signature.
    const endpoints = {
      httpUrl: baseUrl,
      opsUrl: typeof seedOpsTarget === "string" ? seedOpsTarget : `http://127.0.0.1:${seedOpsTarget}`,
    };
    const credential = {
      scheme: "basic", user: resolveAdminUser(opts.adminUser), secret: adminPass, source: adminPassSource(adminPass),
    } satisfies InstanceCredential;
    const creationTarget = { ...endpoints, adminUser: credential.user, adminPass };

    checkCreationDestination(creationTarget);

    // Freeze the answered mode before preparing a new key.
    const prepared = await prepareAgentCreation(creationTarget, agentId, "agentAdd");
    if (prepared.kind === "upgrade_required") {
      printServerUpgradeRequired(baseUrl, "prepare");
      process.exit(1);
    }
    if (prepared.kind === "refused") {
      console.error(
        `Error: the server refused to prepare agent '${agentId}' for creation (HTTP ${prepared.status} ${prepared.code}).`,
      );
      process.exit(1);
    }
    if (prepared.kind !== "prepared" || (prepared.mode !== "bootstrap" && prepared.mode !== "ordinary")) {
      if (prepared.kind === "not_sent") {
        printCreationNotSent("preparation", prepared.refusal ?? prepared.remedy);
        process.exit(1);
      }
      printCreationUnconfirmed(
        "the preparation read",
        agentId,
        creationTarget,
        prepared.kind === "unconfirmed" ? prepared.observed : "unexpected mode",
      );
      return;
    }
    const createMode = prepared.mode;

    let keyFile: AgentKeyFileContents;
    let keySeedBytes: Buffer;
    try {
      ensureAgentKeysDir(keysDir);
      keyFile = readOrCreateAgentKey(privPath, () => {
        if (importedPrivateKey) return importedPrivateKey;
        const kp = nacl.sign.keyPair();
        return Buffer.from(kp.secretKey.slice(0, 32));
      });
      try {
        keySeedBytes = decodeEd25519SeedBytes(keyFile.bytes, privPath);
      } catch (decodeErr: unknown) {
        const detail = decodeErr instanceof Error ? decodeErr.message : String(decodeErr);
        throw new Error(`existing private key file ${privPath} is not a valid Ed25519 key (${detail})`, { cause: decodeErr });
      }
    } catch (err: unknown) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }

    if (keyFile.created) {
      console.log(importedPrivateKey ? `  Key restored: ${privPath}` : `  New key generated: ${privPath}`);
    } else {
      console.log(`  Using existing key: ${privPath}`);
    }

    // Read public key for registration
    const pubKey = nacl.sign.keyPair.fromSeed(new Uint8Array(keySeedBytes)).publicKey;
    const pubKeyB64url = b64url(pubKey);

    // Restore Soul and Memory rows after confirmed creation or matching registration.
    const created = await insertAgentViaAdminMutation(creationTarget, agentId, createMode, pubKeyB64url);
    if (created.kind === "refused") {
      let alreadyRegistered = false;
      let reason = `the server refused to create agent '${agentId}' (HTTP ${created.status} ${created.code}).`;
      if (created.status === 409 && created.code === "agent_already_exists") {
        // A later read reports the stored kind, not the cause of the refusal.
        reason = `Creation was refused because the agent ID already exists (HTTP ${created.status} ${created.code}).`;
        const stored = await readStoredAgentRow({
          opsUrl: endpoints.opsUrl, id: agentId, fetchImpl: instanceOpsFetcher(endpoints, credential) as typeof fetch,
        });
        if (stored.state === "found" && stored.kindRefusal === null && storedAgentKeyMatches(stored.row.publicKey, pubKey)) {
          alreadyRegistered = true;
          console.log(`  Agent '${agentId}' is already registered with this key; import continues.`);
        } else if (stored.state === "found" && stored.kindRefusal !== null) {
          reason += ` A subsequent lookup returned ${stored.kindRefusal}.`;
        }
      }
      if (!alreadyRegistered) {
        console.error(`Error: ${reason} ${keyFile.created ? "New" : "Existing"} private key retained at ${privPath}.`);
        process.exit(1);
      }
    } else if (created.kind !== "inserted") {
      if (created.kind === "not_sent") {
        printCreationNotSent("creation", created.refusal ?? created.remedy);
        console.error(`   Private key: ${privPath}`);
        process.exit(1);
      }
      printCreationUnconfirmed(
        "the agent creation",
        agentId,
        creationTarget,
        created.kind === "unconfirmed" ? created.observed : "unexpected effect",
      );
      console.error(`   Private key: ${privPath}`);
      return;
    } else {
      console.log("  Agent registered");
    }

    // Restore souls before memories: refuseLearnedSoulWrite matches Memory text.
    let soulCount = 0;
    let memCount = 0;
    let failedCount = 0;
    let unknownCount = 0;

    for (const soul of data.souls ?? []) {
      const outcome = await writeRow(endpoints, credential, "Soul", soul);
      if (outcome.kind === "imported") {
        soulCount++;
        continue;
      }
      // A row the server refuses with HTTP 403 for supplying a non-empty
      // `scopeTag` or a non-empty `tags` array is reported with its id and
      // left out of the count; the rest of the export is imported as before
      // (flair#1540).
      if (
        outcome.kind === "failed" &&
        outcome.status === 403 &&
        outcome.error === SOUL_SCOPE_FIELDS_REFUSAL &&
        suppliesSoulScopeFields(soul)
      ) {
        console.log(`${render.icons.warn} Soul ${soul.id} refused: ${outcome.error}`);
        continue;
      }
      if (outcome.kind === "unknown") {
        unknownCount++;
        console.error(`${render.icons.warn} Soul ${soul.id} unknown: ${outcome.message}`);
        continue;
      }
      failedCount++;
      console.error(`${render.icons.error} Soul ${soul.id} failed: ${failureText(outcome)}`);
    }

    for (const mem of data.memories ?? []) {
      const outcome = await writeRow(endpoints, credential, "Memory", mem);
      if (outcome.kind === "imported") {
        memCount++;
        continue;
      }
      if (outcome.kind === "unknown") {
        unknownCount++;
        console.error(`${render.icons.warn} Memory ${mem.id} unknown: ${outcome.message}`);
        continue;
      }
      failedCount++;
      console.error(`${render.icons.error} Memory ${mem.id} failed: ${failureText(outcome)}`);
    }

    console.log(`\n${render.icons.ok} ${render.wrap(render.c.green, `Agent '${agentId}' imported`)}`);
    console.log(render.kv("Memories", `${render.wrap(render.c.bold, String(memCount))}${render.wrap(render.c.dim, `/${(data.memories ?? []).length}`)}`));
    console.log(render.kv("Souls", `${render.wrap(render.c.bold, String(soulCount))}${render.wrap(render.c.dim, `/${(data.souls ?? []).length}`)}`));
    if (failedCount > 0) console.log(render.kv("Failed", String(failedCount)));
    if (unknownCount > 0) console.log(render.kv("Unknown", String(unknownCount)));
    console.log(render.kv("Key", render.wrap(render.c.dim, privPath)));

    // An unknown write outcome exits 3, as the REM runner and `flair memory
    // verify` use it, distinct from the 1 a definite failure exits with.
    if (unknownCount > 0) process.exit(3);
    if (failedCount > 0) process.exit(1);
  });

}
