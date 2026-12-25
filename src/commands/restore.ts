/**
 * restore.ts — extracted from src/cli.ts (flair#1636, epic #1618).
 *
 * Shared cli-locals stay in cli.ts and are injected via bindCli() before
 * register(); this module never imports src/cli.ts. Top-level imports only
 * (no require(), #1653). Compiled strictly via tsconfig.check.src.json.
 */
import { Command } from "commander";
import { addAdminPassOptions, adminPassSource, ApiHttpError, resolveAdminUser } from "../lib/auth-resolve.js";
import { endCommandOnRefusal, instanceTerminalRestFetcher, instanceTerminalRestRequest, type InstanceCredential } from "../lib/instance-credential-send.js";
import { readBackupArtifact } from "../lib/backup-artifact.js";
import { loadApprovedArchive } from "../lib/backup-approval-store.js";
import type { RestoreArchive } from "../lib/restore-archive.js";
import { encodeRecordId } from "../lib/record-id-path.js";
import { prepareAgentCreation } from "../lib/agent-creation.js";
import { decodeAgentPublicKey, storedAgentKeyMatches } from "../lib/agent-public-key.js";
import { invalidAgentKindMessage, isAgentKindInput, storedAgentKindRefusal } from "../lib/principal-kind.js";
import { isPrincipalDeactivated } from "../lib/principal-status.js";
import { escapeTerminalText } from "../lib/terminal-text.js";
import { comparePreservedFields } from "../lib/restore-verify.js";
import { refuseSkillAssignmentWrite, skillSourceIsFilesystemPath } from "../lib/skill-assignment-preflight.js";
import { SEED_SKILL_ID } from "../lib/skill-seed.js";
import { isSkillWrite } from "../lib/skill-tag.js";
import { suppliesSoulScopeFields } from "../lib/soul-scope-fields.js";
import { listAgentCandidates, requireLiveListing, type ApiCall } from "../rem/restore.js";
import * as render from "../render.js";
import { existsSync } from "node:fs";

export type RestoreCli = {
  credentialOpsUrl: (baseUrl: string) => string | undefined;
  resolveHttpPort: (...args: any[]) => any;
};

let cli: RestoreCli;

/** Bind the cli-locals this module depends on. */
export function bindCli(fns: RestoreCli): void {
  cli = fns;
}

function resolveHttpPort(...args: any[]): any {
  return cli.resolveHttpPort(...args);
}

export function register(program: Command): void {
// ─── flair restore ────────────────────────────────────────────────────────────


addAdminPassOptions(
  program
    .command("restore <path>")
    .description("Import a Flair backup archive")
    .option("--merge", "Add/update records without deleting existing (default)")
    .option("--replace", "Delete archived Soul and Memory IDs first, then import")
    .option("--port <port>", "Harper HTTP port")
    .option("--url <url>", "Flair base URL (overrides --port)"),
  "Admin password (or set FLAIR_ADMIN_PASS env)",
)
  .option("--admin-user <name>", "Admin username for Basic auth (env: FLAIR_ADMIN_USER; default: admin)")
  .option("--dry-run", "Show what would be imported without making changes")
  .action(async (backupPath: string, opts) => {
    const baseUrl: string = opts.url ?? `http://127.0.0.1:${resolveHttpPort(opts)}`;
    const adminPass: string = opts.adminPass ?? process.env.FLAIR_ADMIN_PASS ?? "";
    const adminUser = resolveAdminUser(opts.adminUser);
    const dryRun: boolean = Boolean(opts.dryRun);
    const mode: "merge" | "replace" = opts.replace ? "replace" : "merge";

    if (!adminPass) {
      console.error("Error: --admin-pass or FLAIR_ADMIN_PASS required for restore");
      process.exit(1);
    }

    if (!existsSync(backupPath)) {
      console.error(`Error: backup file not found: ${backupPath}`);
      process.exit(1);
    }

    // Preflight (flair#2664), before any request in every mode, dry run
    // included: read the archive once, hash and parse that one buffer, and
    // require the hash to equal the digest flair backup wrote to
    // `<archive>.sha256`. The parse refuses ill-formed UTF-8 or JSON, a
    // repeated key or row id, an unsupported version, and rows restore cannot
    // write (src/lib/restore-archive.ts).
    //
    // An archive with no sidecar (flair#2664 slice 1c) is admitted only by an
    // unrevoked approval in this host's approval store
    // (src/lib/backup-approval-store.ts) for the digest of the bytes just
    // read, and only when the stored copy still hashes to that digest; the
    // rows restored are parsed from that rechecked copy. A sidecar-backed
    // archive needs no approval here.
    const artifact = readBackupArtifact(backupPath);
    let archive: RestoreArchive;
    let admitted: string;
    if (artifact.ok === false && (artifact.code !== "digest-missing" || artifact.sha256 === undefined)) {
      console.error(`Error: ${artifact.reason}`);
      process.exitCode = 1;
      return;
    }
    if (artifact.ok === false) {
      const approved = loadApprovedArchive(artifact.sha256!);
      if (approved.ok === false) {
        const reapprove = approved.code === "store-unsafe" || approved.code === "record-invalid"
          ? ""
          : ` Approve the archive again on this host with flair backup-approval legacy-admit ${backupPath}.`;
        const reason = approved.code === "not-approved"
          ? artifact.reason
          : `archive digest sidecar ${backupPath}.sha256 not found, and ${approved.reason}; restore stopped before any write.${reapprove}`;
        console.error(`Error: ${reason}`);
        process.exitCode = 1;
        return;
      }
      archive = approved.archive;
      admitted = `${approved.sha256} (no digest sidecar; approved on this host by ${approved.record.approvedBy} ` +
        `at ${approved.record.approvedAt}, ${approved.record.admission} admission)`;
    } else {
      archive = artifact.archive;
      admitted = `${artifact.sha256} (matches ${artifact.digestPath})`;
    }

    const { agents, memories, souls } = archive;
    const label = (name: string, row: any): string =>
      escapeTerminalText(`${name} ${row.id} (agent ${name === "Agent" ? row.id : row.agentId})`);
    // flair#2084 — an archived Agent may carry only an absent, "agent" or
    // "human" kind. Checked for every row in every mode, dry run included,
    // before the command action sends any request.
    const archivedKindRefusals = agents.filter((row) => !isAgentKindInput(row.kind));
    if (archivedKindRefusals.length > 0) {
      for (const row of archivedKindRefusals) {
        console.error(`Error: ${label("Agent", row)}: ${escapeTerminalText(invalidAgentKindMessage(row.kind))} Obtain a corrected archive with a matching digest or a fresh approval, then re-run; no rows were changed.`);
      }
      process.exitCode = 1;
      return;
    }
    const failures: string[] = [];
    // flair#3452, flair#2703 — in merge mode an Agent that could not be created,
    // or whose PUT is answered 400, 403 or 404, marks that principal as
    // refused, so restore skips the Soul and Memory writes and
    // verification reads whose archived agentId matches that Agent's ID.
    // The Agent refusal does not stop the remaining attempts. Restore exits 1
    // after verification unless its credential guard terminates the command
    // earlier.
    const refusedPrincipals = new Set<string>();
    function fail(): void {
      for (const failure of failures) console.error(`Error: ${failure}`);
      process.exitCode = 1;
    }
    // The admin password goes only through this command's credential guard
    // (flair#3232). restore writes as admin, so a refusal is not replaced by
    // an agent signature, and the first refusal ends the command.
    const credential: InstanceCredential = { scheme: "basic", user: adminUser, secret: adminPass, source: adminPassSource(adminPass) };
    const endpoints = { httpUrl: baseUrl, opsUrl: cli.credentialOpsUrl(baseUrl) };
    const send = endCommandOnRefusal(instanceTerminalRestFetcher(endpoints, credential));
    // Every preflight read and every restore write targets baseUrl and refuses
    // redirects, so a method-specific redirect is named instead of sent to a
    // location the preflight did not check. The read raises ApiHttpError for a
    // non-2xx reply, which is the shape the reused candidate-listing helper
    // turns into its route guidance.
    const preflightCall: ApiCall = endCommandOnRefusal((method: string, path: string, body?: unknown) =>
      instanceTerminalRestRequest(endpoints, credential, method, path, body, { refuseRedirects: true, withholdResponseBodyDebug: true }));

    console.log(`Restoring from: ${backupPath}`);
    console.log(`Archive SHA-256: ${admitted}`);
    console.log(`Mode: ${mode}${dryRun ? " (dry run)" : ""}`);
    console.log(`  Agents:   ${agents.length}`);
    console.log(`  Memories: ${memories.length}`);
    console.log(`  Souls:    ${souls.length}`);

    async function adminWrite(method: "GET" | "PUT" | "POST" | "DELETE", path: string, body?: unknown): Promise<{ status: number | undefined; answer?: any; redirected: boolean }> {
      try {
        const res = await send(`${baseUrl}${path}`, {
          method,
          headers: { "Content-Type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
        });
        if (res.status >= 300 && res.status < 400) {
          return { status: res.status, redirected: true };
        }
        // The refusal name is read from the body, never the outcome: a body
        // that cannot be read keeps the status this write answered with.
        return { status: res.status, answer: await res.json().catch(() => undefined), redirected: false };
      } catch {
        return { status: undefined, redirected: false };
      }
    }

    /** A redirect on a restore write, named rather than followed. */
    const redirectFailure = (name: string, row: any, method: string, status: number): string =>
      `${label(name, row)}: ${method} was answered with HTTP ${status} redirect, which restore does not follow; `
        + "no request was sent to the redirected location";

    const diagnostic = (name: string, row: any, method: string, status: number | undefined): string =>
      `${label(name, row)}: ${method} failed (HTTP ${status ?? "unavailable"})`;

    if (mode === "replace") {
      // flair#3602 — the server closes a skill on DELETE and refuses the PUT
      // that would open it again, so a replace would end without the skill. The
      // shipped skill is the exception: DELETE removes its row instead of closing
      // it, so the PUT can write it again. The versions of one skill share
      // `skillSubjectId`. The archive alone decides, so this also stops a
      // replace into an instance that does not hold the skills.
      const skills = [...new Set(memories
        .filter((row) => isSkillWrite(row) && row.id !== SEED_SKILL_ID)
        .map((row) => String(row.skillSubjectId || row.id)))];
      if (skills.length > 0) {
        const named = skills.slice(0, 5).map(escapeTerminalText).join(", ") + (skills.length > 5 ? ` and ${skills.length - 5} more` : "");
        console.error(`Error: the archive holds ${skills.length} skill${skills.length === 1 ? "" : "s"} (${named}), and this version cannot write a skill back after --replace has deleted it. Restore stopped before any write or delete; nothing was changed.`);
        console.error("Run the restore without --replace, also into an instance that does not hold these skills: it deletes no skill. It can add a missing skill that was never updated or removed, and it reports each skill version that it cannot write.");
        process.exitCode = 1;
        return;
      }

      // A replace replay sends every archived Soul row back whole after
      // deleting the archived ids. The server refuses a Soul write that
      // supplies a non-empty `scopeTag` or `tags` array (flair#1540) or whose
      // `value` equals a same-agent Memory content or MemoryCandidate claim
      // (resources/soul-write-policy.ts), so a row either rule would refuse
      // must stop the replay before the deletes, or the refused row may lose
      // its live copy (flair#2931, #2941). Merge mode deletes nothing and is
      // not checked here.
      //
      // The learned-content comparison runs against the state each Soul PUT
      // will meet: the archived Memory ids are deleted first, and a failed
      // Memory DELETE stops the run before any Soul delete, so those rows are
      // gone when the Souls are written. They are written back after the Souls,
      // so a live Memory row counts only when its id is not in the archive.
      // Every live candidate counts: replace never deletes MemoryCandidate rows.
      //
      // A concurrent same-agent write between this preflight and the PUT is not
      // covered.
      const LEARNED_REFUSAL = "soul_value_is_learned_content";
      const writtenSouls = souls;
      const refusals: string[] = [];
      const scopeRefused = new Set<string>();
      for (const row of writtenSouls) {
        if (!suppliesSoulScopeFields(row)) continue;
        scopeRefused.add(String(row.id));
        refusals.push(
          `Error: Soul ${row.id}: the archived row supplies a non-empty scopeTag or tags array, `
            + "which the Soul scope-field rule refuses; edit that row in the archive, then re-run; no rows were deleted",
        );
      }

      // The copied predicate's filesystem classification reads this CLI
      // process's tmpdir/TMPDIR/TMP/TEMP and working directory, while the
      // server uses its own environment (resources/skill-provenance.ts), so a
      // filesystem-path source can be durable to one and not the other.
      // Replace (dry-run included) refuses every such row before any delete; a
      // non-path source keeps the environment-independent copied predicate.
      const filesystemSourceRefused = new Set<string>();
      for (const row of writtenSouls) {
        const id = String(row.id);
        if (scopeRefused.has(id)) continue;
        if (!skillSourceIsFilesystemPath(row)) continue;
        filesystemSourceRefused.add(id);
        refusals.push(
          `Error: Soul ${row.id}: its skill-assignment source is a filesystem path, whose durability `
            + "the server decides from its own environment; restore without --replace, or edit that "
            + "row's source in the archive, then re-run; no rows were deleted",
        );
      }

      // The Soul PUT also refuses a skill-assignment row that the copied
      // predicate refuses. The PUT sees no stored row (`existing` is
      // undefined) only after a successful Soul DELETE; a failed DELETE is
      // recorded and the PUT still runs, so the stored row may still exist.
      const writeRuleRefused = new Set<string>();
      for (const row of writtenSouls) {
        const id = String(row.id);
        if (scopeRefused.has(id) || filesystemSourceRefused.has(id)) continue;
        const skillDenied = refuseSkillAssignmentWrite(row);
        if (!skillDenied) continue;
        writeRuleRefused.add(id);
        let code = "skill-assignment";
        try {
          const body = (await skillDenied.json()) as { error?: unknown };
          if (typeof body?.error === "string") code = body.error;
        } catch {
          /* keep the rule name */
        }
        refusals.push(
          `Error: Soul ${row.id}: the archived row would be refused by the Soul skill-assignment rule (${code}); `
            + "edit that row in the archive, then re-run; no rows were deleted",
        );
      }

      // Soul id -> value each Soul PUT will send, per owning agent.
      const learnedCandidates = new Map<string, Map<string, string[]>>();
      for (const row of writtenSouls) {
        const id = String(row.id);
        if (scopeRefused.has(id) || filesystemSourceRefused.has(id) || writeRuleRefused.has(id)) continue;
        if (typeof row.value !== "string" || row.value === "") continue;
        if (typeof row.agentId !== "string" || row.agentId === "") continue;
        let byValue = learnedCandidates.get(row.agentId);
        if (byValue === undefined) {
          byValue = new Map();
          learnedCandidates.set(row.agentId, byValue);
        }
        const ids = byValue.get(row.value) ?? [];
        ids.push(id);
        byValue.set(row.value, ids);
      }

      const learnedRefusal = (soulId: string, table: "Memory" | "MemoryCandidate", row: any): string => {
        const field = table === "Memory" ? "content" : "claim";
        const subject = row?.id === undefined || row.id === null || row.id === ""
          ? `a ${table} row without an id`
          : `${table} ${row.id}`;
        return `Error: Soul ${soulId}: its value equals the ${field} of the same agent's ${subject}, `
          + `which the Soul learned-content rule refuses (${LEARNED_REFUSAL}); `
          + `remove or edit that ${table} row or the archived Soul's value, then re-run; no rows were deleted`;
      };

      // A live Memory row whose id is in the archive is deleted before the
      // Souls are written, so it does not count as a survivor.
      const archivedMemoryIds = new Set(
        memories.filter((row: any) => row?.id !== undefined && row.id !== null && row.id !== "").map((row: any) => String(row.id)),
      );

      try {
        for (const [agentId, byValue] of learnedCandidates) {
          const liveMemories = requireLiveListing(
            await preflightCall("GET", `/Memory?agentId=${encodeURIComponent(agentId)}`),
            "Memory",
            agentId,
          );
          const survivorByContent = new Map<string, any>();
          for (const memory of liveMemories) {
            if (!memory || typeof memory !== "object" || Array.isArray(memory)) {
              throw new Error(`the Memory listing for agent ${agentId} carries a row that is not an object`);
            }
            if (memory.agentId !== agentId) continue;
            if (typeof memory.content !== "string") continue;
            const id = memory.id === undefined || memory.id === null || memory.id === "" ? undefined : String(memory.id);
            if (id !== undefined && archivedMemoryIds.has(id)) continue;
            if (!survivorByContent.has(memory.content)) survivorByContent.set(memory.content, memory);
          }

          const unmatched = new Map(byValue);
          for (const [value, soulIds] of byValue) {
            const match = survivorByContent.get(value);
            if (match === undefined) continue;
            for (const soulId of soulIds) refusals.push(learnedRefusal(soulId, "Memory", match));
            unmatched.delete(value);
          }
          if (unmatched.size === 0) continue;

          // The admin candidate route lists ids only; each listed row is read
          // until every unmatched value has matched, to compare its claim
          // exactly.
          const candidates = await listAgentCandidates(preflightCall, agentId);
          for (const candidate of candidates) {
            if (unmatched.size === 0) break;
            const row = await preflightCall("GET", `/MemoryCandidate/${encodeRecordId(candidate.id)}`);
            if (!row || typeof row !== "object" || Array.isArray(row) || typeof row.claim !== "string") {
              throw new Error(`MemoryCandidate ${candidate.id} could not be read as a row with a claim`);
            }
            if (row.agentId !== agentId) continue;
            const soulIds = unmatched.get(row.claim);
            if (soulIds === undefined) continue;
            for (const soulId of soulIds) refusals.push(learnedRefusal(soulId, "MemoryCandidate", candidate));
            unmatched.delete(row.claim);
          }
        }
      } catch (err: any) {
        // A refusal already collected stays visible even when a later listing
        // read fails: the operator should see each refusal collected so far,
        // not only the error that stopped it (flair#2941).
        for (const refusal of refusals) console.error(escapeTerminalText(refusal));
        console.error(escapeTerminalText(`Error: ${err?.message ?? String(err)}`));
        console.error(
          "Error: the replace stopped before any delete: a Soul write rule could not be checked against "
            + "the live rows; check the target's Memory listing and MemoryCandidate listing responses, "
            + "then re-run. No rows were deleted.",
        );
        process.exitCode = 1;
        return;
      }

      if (refusals.length > 0) {
        for (const refusal of refusals) console.error(escapeTerminalText(refusal));
        process.exitCode = 1;
        return;
      }
    }

    // flair#2084, flair#2703 — each archived Agent's live row is read before the
    // first write; null when the instance does not hold it (404). Any other
    // failed read, or an answer that is not this Agent's row, stops the restore
    // here. So does a stored kind that may not act, in replace mode only: merge
    // deletes nothing and reports the answer to that Agent's PUT.
    const live = new Map<string, any>();
    const stopped = mode === "replace"
      ? "the replace stopped before any delete. No rows were deleted."
      : "the restore stopped before any write. No rows were changed.";
    for (const agent of agents) {
      let row: any = null;
      let problem: string | undefined;
      try {
        row = await preflightCall("GET", `/Agent/${encodeRecordId(agent.id)}`);
        const refusal = storedAgentKindRefusal(row?.kind);
        if (row === null || typeof row !== "object" || row.id !== agent.id) problem = "the live row read did not answer this Agent's row";
        else if (mode === "replace" && refusal !== null) problem = `the live row's stored kind may not act (${refusal})`;
      } catch (err: unknown) {
        // The status only: the server's text and the exception's message are not printed.
        const answer = err instanceof ApiHttpError ? `HTTP ${err.status}` : "unavailable";
        if (answer !== "HTTP 404") problem = `GET of the live row failed (${answer})`;
      }
      if (problem !== undefined) {
        console.error(`Error: ${label("Agent", agent)}: ${problem}; ${stopped}`);
        process.exitCode = 1;
        return;
      }
      live.set(agent.id, row);
    }
    /** What an archived Agent is stored as: `role` decides about `admin`; a stored one keeps its key and creation time, and stays deactivated. */
    const agentRow = (row: any): any => {
      const held = live.get(row.id);
      return { ...row, admin: row.role === "admin", ...(held && { publicKey: held.publicKey, createdAt: held.createdAt }), ...(isPrincipalDeactivated(held) && { status: held.status }) };
    };
    /** A Memory as it is sent: without the mark of the last write-back on the backed-up instance, which the server refuses from every client and sets itself, and without promotion fields that all hold no value, as an edit leaves them. */
    const memoryRow = ({ writeBackWriteId: _mark, ...row }: any): any => {
      const promotion = ["promotionStatus", "promotedAt", "promotedBy", "promotionContentHash"];
      if (promotion.every((field) => row[field] == null)) for (const field of promotion) delete row[field];
      return row;
    };
    const holdsArchivedKey = (row: any): boolean => {
      const [key, stored] = [decodeAgentPublicKey(row.publicKey), live.get(row.id).publicKey];
      return stored === row.publicKey || (key !== null && storedAgentKeyMatches(stored, key));
    };
    const toCreate = agents.filter((row) => live.get(row.id) === null);
    const otherKey = agents.filter((row) => live.get(row.id) !== null && !holdsArchivedKey(row));
    const sameKey = agents.filter((row: any) => live.get(row.id) !== null && holdsArchivedKey(row));
    // An Agent that equals the archive is not written: a PUT would give it a new updatedAt.
    const toUpdate = sameKey.filter((row) => comparePreservedFields("Agent", agentRow(row), live.get(row.id)).length > 0);
    const say = (text: string, rows: readonly any[], more = ""): void => {
      if (rows.length > 0) console.log(`  ${text} (${rows.length}): ${rows.map((row) => escapeTerminalText(row.id)).join(", ")}${more}`);
    };
    say("Agents to create", toCreate);
    say("Agents to update", toUpdate);
    say("Left as stored, since the stored agent has another public key", otherKey.filter((row) => live.get(row.id).publicKey !== "pending"),
      "\n    The archived Souls and Memories are written; they then belong to the agent with the stored key.");
    say("Left as stored, since the stored agent has no public key yet", otherKey.filter((row) => live.get(row.id).publicKey === "pending"),
      "\n    The archived Souls and Memories are written. For the archived key, run flair agent remove <id> --keep-keys and restore again; the removal also deletes Memories and Souls that the archive does not hold. For a new key, run flair agent rotate-key <id>.");
    say("Stays deactivated, until flair principal enable <id>", sameKey.filter((row: any) => isPrincipalDeactivated(live.get(row.id)) && !isPrincipalDeactivated(row)));
    say("Becomes deactivated", toUpdate.filter((row: any) => !isPrincipalDeactivated(live.get(row.id)) && isPrincipalDeactivated(row)));
    say("Becomes an administrator", [...toCreate, ...toUpdate].filter((row) => row.role === "admin" && live.get(row.id)?.role !== "admin"));
    say("No longer an administrator by its role", toUpdate.filter((row) => row.role !== "admin" && live.get(row.id).role === "admin"));

    // For this purpose the server checks the form of the id and does not look it up, so one fixed id serves every archive.
    if (toCreate.length > 0) {
      const prepared = await prepareAgentCreation({ httpUrl: baseUrl, opsUrl: endpoints.opsUrl!, adminUser, adminPass }, "restore", "restoreAgent");
      if (prepared.kind !== "prepared") {
        console.error(`Error: ${prepared.kind === "upgrade_required"
          ? "the server cannot create archived agents (it does not know restoreAgent); upgrade it, then run the restore again"
          : `the server did not confirm that it can create archived agents (${"observed" in prepared ? prepared.observed : "code" in prepared ? `HTTP ${prepared.status} ${prepared.code}` : "not sent"})`}; ${stopped}`);
        process.exitCode = 1;
        return;
      }
    }

    if (dryRun) {
      console.log("\n✅ Dry run complete — no changes made");
      return;
    }

    if (mode === "replace") {
      console.log("\nDeleting existing data (replace mode)...");
      // Memory rows go first: the learned-content check above assumes the
      // archived Memory ids are gone before a Soul write. A Memory DELETE the
      // server refuses leaves that row in place, so stop here rather than
      // delete a Soul whose PUT the surviving row would refuse.
      // Archived Memories whose DELETE succeeded or whose outcome is unknown:
      // if a later DELETE fails, attempt their write-back, verify each successful
      // PUT, and report any PUT or verification failure by id.
      const memoriesToRestore: any[] = [];
      for (const row of memories) {
        const { status, redirected } = await adminWrite("DELETE", `/Memory/${encodeRecordId(row.id)}`);
        if (redirected) {
          failures.push(redirectFailure("Memory", row, "DELETE", status!));
        } else if (status === undefined || (status !== 404 && (status < 200 || status >= 300))) {
          failures.push(diagnostic("Memory", row, "DELETE", status));
          if (status === undefined) memoriesToRestore.push(row);
        } else if (status >= 200 && status < 300) {
          memoriesToRestore.push(row);
        }
      }
      if (failures.length > 0) {
        console.error("Error: a Memory DELETE failed; no Soul row was deleted.");
        // Attempt the archived Memory write-backs, verify each successful PUT,
        // and report any PUT or verification failure by id.
        for (const row of memoriesToRestore) {
          const { status, redirected } = await adminWrite("PUT", `/Memory/${encodeRecordId(row.id)}`, memoryRow(row));
          if (redirected || status === undefined || status < 200 || status >= 300) {
            failures.push(
              `${label("Memory", row)}: could not be restored after a later DELETE failed (`
                + `${redirected ? `PUT was answered with HTTP ${status} redirect, which restore does not follow` : `PUT HTTP ${status ?? "unavailable"}`})`,
            );
            continue;
          }
          let problem: string | undefined;
          try {
            const res = await send(`${baseUrl}/Memory/${encodeRecordId(row.id)}`, {
              redirect: "manual",
              signal: AbortSignal.timeout(10_000),
            });
            if (res.status >= 300 && res.status < 400) {
              problem = `GET verification was answered with HTTP ${res.status} redirect, which restore does not follow`;
            } else if (!res.ok) {
              problem = `GET verification failed (HTTP ${res.status})`;
            } else {
              const restored = await res.json();
              const mismatched = comparePreservedFields("Memory", row, restored);
              if (!restored || typeof restored !== "object" || Array.isArray(restored)) {
                problem = "GET verification returned a row that is not an object";
              } else if (restored.id !== row.id) {
                problem = "GET verification returned a different id";
              } else if (mismatched.length > 0) {
                problem = `GET verification failed (field mismatch: ${mismatched.join(", ")})`;
              }
            }
          } catch {
            problem = "GET verification failed";
          }
          if (problem !== undefined) {
            failures.push(`${label("Memory", row)}: could not be restored after a later DELETE failed: ${problem}`);
          }
        }
        fail();
        return;
      }
      for (const row of souls) {
        const { status, redirected } = await adminWrite("DELETE", `/Soul/${encodeRecordId(row.id)}`);
        if (redirected) {
          failures.push(redirectFailure("Soul", row, "DELETE", status!));
        } else if (status === undefined || (status !== 404 && (status < 200 || status >= 300))) {
          failures.push(diagnostic("Soul", row, "DELETE", status));
        }
      }
    }

    const collections = [
      { name: "Agent", rows: [...toCreate, ...toUpdate] },
      { name: "Soul", rows: souls },
      { name: "Memory", rows: memories },
    ];
    const sourceInstanceId = (typeof archive.instanceId === "string" && archive.instanceId) || null;
    const failedAgents = new Set<string>();
    for (const { name, rows } of collections) {
      console.log(`Restoring ${name} records...`);
      for (const row of rows) {
        if (name !== "Agent" && refusedPrincipals.has(String(row.agentId))) continue;
        const creates = name === "Agent" && live.get(row.id) === null;
        if (name === "Agent" && !creates) {
          // The PUT replaces the whole row, so a change since the first read would be lost. A row that is gone answers 404 to the PUT too.
          const now = await adminWrite("GET", `/Agent/${encodeRecordId(row.id)}`);
          if (now.status !== 404 && comparePreservedFields("Agent", live.get(row.id), { ...(now.status === 200 && now.answer) }).length > 0) {
            failedAgents.add(row.id);
            failures.push(`${label(name, row)}: not written, since the agent changed or could not be read again while the restore ran; run the restore again`);
            continue;
          }
        }
        const method = creates ? "POST" : "PUT";
        const { status, answer, redirected } = creates
          ? await adminWrite(method, "/AgentAdminMutation", { op: "restoreAgent", id: row.id, agent: row, sourceInstanceId })
          : await adminWrite(method, `/${name}/${encodeRecordId(row.id)}`, name === "Agent" ? agentRow(row) : name === "Memory" ? memoryRow(row) : row);
        if (!redirected && status !== undefined && status >= 200 && status < 300) {
          if (creates && answer?.configured_admin === true) say("Administrator by the server's FLAIR_ADMIN_AGENTS, whatever its row says", [row]);
          continue;
        }
        let failure = redirected ? redirectFailure(name, row, method, status!) : diagnostic(name, row, method, status);
        // A failed Soul or Agent write appends the `error` name of the answer,
        // if it has one, so a learned-content 403, a 409 or a 404 is named
        // rather than read as an auth failure (flair#2931, #2941, #3489).
        if (name !== "Memory" && typeof answer?.error === "string") failure += escapeTerminalText(`: ${answer.error}${typeof answer.field === "string" ? ` (${answer.field})` : ""}`);
        if (name === "Agent") {
          failedAgents.add(row.id);
          if (status === 404 || status === 409 || answer?.error === "agent_write_unavailable") failure += "; the agent may have changed while the restore ran, run the restore again";
          else if (answer?.error === "write_outcome_unknown") failure += "; whether it was written is not known, run the restore again; if it says the same, restart the server first";
          if (mode === "merge" && (creates || status === 400 || status === 403 || status === 404)) {
            refusedPrincipals.add(row.id);
            const owned = (list: readonly any[]): number => list.filter((item) => item.agentId === row.id).length;
            failure += `; its Souls (${owned(souls)}) and Memories (${owned(memories)}) were not written`;
          }
        }
        failures.push(failure);
      }
    }

    for (const { name, rows } of collections) {
      for (const row of rows) {
        if (name === "Agent" ? failedAgents.has(row.id) : refusedPrincipals.has(String(row.agentId))) continue;
        const path = `/${name}/${encodeRecordId(row.id)}`;
        let status: number | undefined;
        let restored: any;
        let redirect: number | undefined;
        try {
          const res = await send(`${baseUrl}${path}`, {
            redirect: "manual",
            signal: AbortSignal.timeout(10_000),
          });
          status = res.status;
          if (res.status >= 300 && res.status < 400) {
            redirect = res.status;
            throw new Error();
          }
          if (!res.ok) throw new Error();
          restored = await res.json();
          if (!restored || typeof restored !== "object" || Array.isArray(restored)
            || restored.id !== row.id
            || (name !== "Agent" && restored.agentId !== row.agentId)) {
            throw new Error();
          }
        } catch {
          failures.push(redirect === undefined
            ? `${diagnostic(name, row, "GET", status)}: verification failed`
            : `${label(name, row)}: GET verification was answered with HTTP ${redirect} redirect, which restore does not follow`);
          continue;
        }
        // Report mismatched field names without mismatched content values.
        const mismatched = comparePreservedFields(name, name === "Agent" ? agentRow(row) : row, restored);
        if (mismatched.length > 0) {
          failures.push(`${label(name, row)}: GET verification failed (field mismatch: ${mismatched.join(", ")})`);
        }
      }
    }
    if (failures.length) { fail(); return; }
    const agentCount = agents.length - otherKey.length;
    const memoryCount = memories.length;
    const soulCount = souls.length;

    console.log(`\n${render.icons.ok} ${render.wrap(render.c.green, "Restore complete")}`);
    console.log(render.kv("Agents restored", `${render.wrap(render.c.bold, String(agentCount))}${render.wrap(render.c.dim, `/${agents.length}`)}`));
    console.log(render.kv("Memories restored", `${render.wrap(render.c.bold, String(memoryCount))}${render.wrap(render.c.dim, `/${memories.length}`)}`));
    console.log(render.kv("Souls restored", `${render.wrap(render.c.bold, String(soulCount))}${render.wrap(render.c.dim, `/${souls.length}`)}`));
  });

}
