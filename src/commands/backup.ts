/**
 * backup.ts — extracted from src/cli.ts (flair#1636, epic #1618).
 *
 * Shared cli-locals stay in cli.ts and are injected via bindCli() before
 * register(); this module never imports src/cli.ts. Top-level imports only
 * (no require(), #1653). Compiled strictly via tsconfig.check.src.json.
 */
import { Command } from "commander";
import { readExactTableCount } from "../lib/ops-table-count.js";
import { adminPassSource, resolveAdminUser } from "../lib/auth-resolve.js";
import { endCommandOnRefusal, instanceOpsFetcher, instanceTerminalRestFetcher, type InstanceCredential } from "../lib/instance-credential-send.js";
import { FETCH_WAIT_LIMIT_MS } from "../lib/long-request.js";
import { flairBackupOutputPath } from "../lib/flair-paths.js";
import { publishBackupArtifact } from "../lib/backup-artifact.js";
import { decideInstanceAnswer, readableInstanceRows } from "../lib/instance-identity-row.js";
import * as render from "../render.js";

export type BackupCli = {
  addSharedCredentialOptions: (...args: any[]) => any;
  resolveHttpPort: (...args: any[]) => any;
  resolveOpsPort: (...args: any[]) => any;
  resolveOpsTarget: (opts: { opsTarget?: string }) => string | undefined;
  resolveOpsUrlFromTarget: (...args: any[]) => any;
};

let cli: BackupCli;

/** Bind the cli-locals this module depends on. */
export function bindCli(fns: BackupCli): void {
  cli = fns;
}

function addSharedCredentialOptions(...args: any[]): any {
  return cli.addSharedCredentialOptions(...args);
}

function resolveHttpPort(...args: any[]): any {
  return cli.resolveHttpPort(...args);
}

function resolveOpsPort(...args: any[]): any {
  return cli.resolveOpsPort(...args);
}

function resolveOpsUrlFromTarget(...args: any[]): any {
  return cli.resolveOpsUrlFromTarget(...args);
}

export function register(program: Command): void {
// ─── flair backup ────────────────────────────────────────────────────────────


addSharedCredentialOptions(
  program
    .command("backup")
    .description("Export agents, memories, and souls to a JSON archive")
    .addHelpText("after", "Collections are read separately and can reflect different moments.")
    .option("--output <path>", "Output file path (default: ~/.flair/backups/flair-backup-<timestamp>.json)")
    .option("--agents <ids>", "Comma-separated agent IDs to include (default: all)")
    .option("--port <port>", "Harper HTTP port")
    .option("--ops-target <url>", "Operations API target URL (env: FLAIR_OPS_TARGET)")
    .option("--ops-timeout-ms <ms>", "Operations request timeout, 1–600000 ms (env: FLAIR_BACKUP_OPS_TIMEOUT_MS; default: 10000)")
    .option("--url <url>", "Flair base URL (overrides --port)"),
).action(async (opts: any) => {
    const baseUrl: string = opts.url ?? `http://127.0.0.1:${resolveHttpPort(opts)}`;
    // Env is a second-class fallback after the explicit flags (same order
    // backup used before the shared helper). FLAIR_ADMIN_PASS is still
    // accepted so existing scripts keep working.
    const adminPass: string = opts.adminPass ?? process.env.FLAIR_ADMIN_PASS ?? "";
    const adminUser = resolveAdminUser(opts.adminUser);

    if (!adminPass) {
      console.error("Error: --admin-pass, --admin-pass-file, or FLAIR_ADMIN_PASS required for backup");
      process.exit(1);
    }

    // flair#968: `flair backup > file.json` captures the progress report, not
    // the archive (which goes to --output, defaulting to ~/.flair/backups/...).
    // The result was exit 0 and a plausible-looking file of a few hundred bytes —
    // a false success immediately before a destructive upgrade.
    //
    // When stdout is not a TTY, route progress output to stderr. The archive
    // still goes to --output / the default path. This makes `flair backup >
    // file.json` produce an EMPTY file — unmistakably not a valid archive —
    // while leaving default-path callers (schedulers, cron) completely
    // unaffected.
    const log = process.stdout.isTTY
      ? console.log.bind(console)
      : console.error.bind(console);

    const opsTarget = cli.resolveOpsTarget(opts);
    const opsUrl: string = opsTarget
      ? opsTarget.replace(/\/$/, "")
      : opts.port !== undefined
        ? `http://127.0.0.1:${resolveHttpPort(opts) - 1}`
        : opts.url
          ? resolveOpsUrlFromTarget(opts.url)
          : `http://127.0.0.1:${resolveOpsPort(opts)}`;
    // The admin password goes only through this command's credential guard
    // for baseUrl and this one opsUrl (flair#3232). backup is a whole-instance
    // read, so a refusal is not replaced by an agent signature, and the first
    // refusal ends the command: no other derivation of opsUrl is tried.
    const credential: InstanceCredential = { scheme: "basic", user: adminUser, secret: adminPass, source: adminPassSource(adminPass) };
    const endpoints = { httpUrl: baseUrl, opsUrl };
    const restSend = endCommandOnRefusal(instanceTerminalRestFetcher(endpoints, credential));
    const opsSend = endCommandOnRefusal(instanceOpsFetcher(endpoints, credential));
    const opsTimeoutMs = Number(opts.opsTimeoutMs ?? process.env.FLAIR_BACKUP_OPS_TIMEOUT_MS ?? 10_000);
    if (!Number.isSafeInteger(opsTimeoutMs) || opsTimeoutMs < 1 || opsTimeoutMs > 600_000) {
      throw new Error("--ops-timeout-ms / FLAIR_BACKUP_OPS_TIMEOUT_MS must be an integer from 1 to 600000");
    }

    type Row = Record<string, unknown> & { id: string };
    const ids = { Agent: new Set<string>(), Memory: new Set<string>(), Soul: new Set<string>() };

    async function adminGet(table: keyof typeof ids, agentId?: string): Promise<Row[]> {
      const path = `/${table}/${agentId === undefined ? "" : `?agentId=${encodeURIComponent(agentId)}`}`;
      const context = agentId === undefined ? table : `${table} for agent ${agentId}`;
      try {
        const res = await restSend(`${baseUrl}${path}`, {
          signal: AbortSignal.timeout(10_000),
        }).catch(() => { throw new Error("request failed"); });
        if (!res.ok) {
          throw new Error(`GET ${path} failed (${res.status})`);
        }
        const rows: unknown = await res.json().catch(() => { throw new Error("invalid JSON response"); });
        if (!Array.isArray(rows)) throw new Error("expected an array response");
        for (const [index, row] of rows.entries()) {
          if (!row || typeof row !== "object" || typeof row.id !== "string" || !row.id.trim()) {
            throw new Error(`row ${index}: missing or invalid id`);
          }
          if (ids[table].has(row.id)) throw new Error(`row ${index}: duplicate id`);
          if (agentId !== undefined && row.agentId !== agentId) {
            throw new Error(`row ${index}: agentId does not match ${agentId}`);
          }
          ids[table].add(row.id);
        }
        return rows;
      } catch (error) {
        throw new Error(`${context}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    async function opsPost(body: Record<string, unknown>, context: string): Promise<unknown> {
      const signal = AbortSignal.timeout(opsTimeoutMs);
      try {
        const res = await opsSend(opsUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal,
          long: opsTimeoutMs > FETCH_WAIT_LIMIT_MS,
        }).catch((error) => {
          if (signal.aborted || error instanceof Error && error.name === "TimeoutError") throw error;
          throw new Error("request failed");
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        return await res.json().catch((error) => {
          if (signal.aborted) throw error;
          throw new Error("invalid JSON response");
        });
      } catch (error) {
        if (signal.aborted && signal.reason?.name === "TimeoutError" || error instanceof Error && error.name === "TimeoutError") {
          const timeout = new Error(`${context}: request timed out after ${opsTimeoutMs}ms`, { cause: error });
          timeout.name = "TimeoutError";
          throw timeout;
        }
        throw new Error(`${context}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    type Table = keyof typeof ids;
    type Inventory = Map<string, unknown>;

    const rowCount = (table: Table): Promise<number> => readExactTableCount(opsPost, table);

    async function inventory(table: Table): Promise<Inventory> {
      const expected = await rowCount(table);
      const parsed: any = await opsPost({
        operation: "search_by_value", database: "flair", table,
        search_attribute: "id", search_value: "*", get_attributes: table === "Agent" ? ["id"] : ["id", "agentId"],
      }, `${table} inventory`);
      const rows = Array.isArray(parsed) ? parsed : parsed?.results;
      if (!Array.isArray(rows)) throw new Error(`${table} inventory: expected a row array`);
      const result: Inventory = new Map();
      for (const row of rows) {
        if (!row || typeof row.id !== "string" || !row.id.trim() || result.has(row.id)) {
          throw new Error(`${table} inventory: invalid or duplicate id`);
        }
        result.set(row.id, row.agentId);
      }
      if (result.size !== expected) {
        throw new Error(`${table}: server reports ${expected} rows, inventory read ${result.size}`);
      }
      const after = await rowCount(table);
      if (after !== expected) throw new Error(`${table}: source count changed; retry backup when writes are paused`);
      return result;
    }

    function verifyRows(table: Table, rows: Row[], expected: Inventory, agentId?: string): void {
      const selected = new Set([...expected].filter(([, owner]) => agentId === undefined || owner === agentId).map(([id]) => id));
      const context = agentId === undefined ? table : `${table} for agent ${agentId}`;
      if (rows.length !== selected.size) {
        throw new Error(`${context}: server reports ${selected.size} rows, backup read ${rows.length}`);
      }
      if (rows.some(row => !selected.has(row.id))) throw new Error(`${context}: backup ids differ from inventory`);
    }

    const inventories = { Agent: await inventory("Agent"), Memory: await inventory("Memory"), Soul: await inventory("Soul") };

    log("Fetching agents...");
    const allAgents = await adminGet("Agent");
    verifyRows("Agent", allAgents, inventories.Agent);
    const filterIds: string[] | null = opts.agents ? opts.agents.split(",").map((s: string) => s.trim()) : null;
    if (filterIds) {
      for (const id of filterIds) {
        if (!ids.Agent.has(id)) throw new Error(`Agent ${id || "(empty id)"}: requested agent was not returned`);
      }
    }
    const agents = filterIds ? allAgents.filter(a => filterIds.includes(a.id)) : allAgents;

    async function readOwnedRows(table: "Memory" | "Soul"): Promise<Row[]> {
      const owners = new Set(agents.map(agent => agent.id));
      const orphanOwners = [...inventories[table].values()].filter(owner => typeof owner !== "string" || !ids.Agent.has(owner));
      const orphanCount = orphanOwners.length;
      if (!filterIds) {
        for (const owner of orphanOwners) {
          if (typeof owner !== "string" || !owner.trim()) {
            throw new Error(`${table}: backup refused; ${orphanCount} rows have no Agent owner; repair missing or invalid agentId values and retry`);
          }
          owners.add(owner);
        }
      }
      const received: Row[] = [];
      for (const owner of owners) {
        try {
          const rows = await adminGet(table, owner);
          verifyRows(table, rows, inventories[table], owner);
          received.push(...rows);
        } catch (error) {
          if (!filterIds && orphanCount) {
            throw new Error(`${error instanceof Error ? error.message : String(error)}; ${orphanCount} rows have no Agent owner; repair the unreadable owner rows or pause writers and retry`);
          }
          throw error;
        }
      }
      if (!filterIds) {
        const expected = await rowCount(table);
        if (received.length !== expected) {
          throw new Error(`${table}: server reports ${expected} rows, backup read ${received.length}; ${orphanCount} rows have no Agent owner; pause writers and maintenance, then retry`);
        }
        verifyRows(table, received, inventories[table]);
      }
      return received;
    }

    log("Fetching memories...");
    const memories = await readOwnedRows("Memory");

    log("Fetching souls...");
    const souls = await readOwnedRows("Soul");

    for (const table of ["Agent", "Memory", "Soul"] as const) {
      const after = await inventory(table);
      const before = inventories[table];
      if (after.size !== before.size || [...before].some(([id, owner]) => !after.has(id) || after.get(id) !== owner)) {
        throw new Error(`${table}: source ids changed; retry backup when writes are paused`);
      }
    }

    // Restore tells the agents of this instance from those of another by this id (flair#2703).
    const instanceRead: any = await opsPost({
      operation: "search_by_value", database: "flair", table: "Instance", search_attribute: "id", search_value: "*", get_attributes: ["id"],
    }, "Instance");
    const instanceRows = Array.isArray(instanceRead) ? instanceRead : instanceRead?.results;
    if (!Array.isArray(instanceRows)) throw new Error("Instance: expected a row array");
    const instance = decideInstanceAnswer(readableInstanceRows(instanceRows));

    const backup = {
      version: 1,
      createdAt: new Date().toISOString(),
      source: baseUrl,
      instanceId: instance.kind === "answer" ? instance.row.id : null,
      agents,
      memories,
      souls,
    };

    // Determine output path
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const defaultOutput = flairBackupOutputPath(timestamp);
    const outputPath: string = opts.output ?? defaultOutput;
    const serialized = JSON.stringify(backup, null, 2) + "\n";
    // flair#2664: the archive is published together with `<output>.sha256`,
    // the SHA-256 of exactly these bytes as read back from disk. The previous
    // sidecar is removed before the archive changes and the new one is written
    // after it is in place, so a crash of this backup never leaves the sidecar
    // it wrote beside other bytes. Concurrent backups to one output path are
    // not serialized; a mismatched pair they leave is refused at restore
    // (src/lib/backup-artifact.ts).
    let sha256: string;
    let digestPath: string;
    let stagingLeft: { path: string; reason: string } | undefined;
    try {
      ({ sha256, digestPath, stagingLeft } = publishBackupArtifact({
        outputPath,
        serialized,
        verify(written) {
          const archive = JSON.parse(written);
          for (const table of ["agents", "memories", "souls"] as const) {
            if (!Array.isArray(archive[table]) || archive[table].length !== backup[table].length) {
              throw new Error(`${table}: archive count does not match fetched count ${backup[table].length}`);
            }
            for (const [index, row] of backup[table].entries()) {
              if (archive[table][index]?.id !== row.id) {
                throw new Error(`${table} row ${row.id}: archive id does not match fetched id`);
              }
              if (JSON.stringify(archive[table][index]) !== JSON.stringify(row)) {
                throw new Error(`${table} row ${row.id}: archive contents do not match fetched row`);
              }
            }
          }
          if (written !== serialized) throw new Error("archive contents do not match fetched data");
        },
      }));
    } catch (error) {
      throw new Error(`Backup archive ${outputPath}: ${error instanceof Error ? error.message : String(error)}`);
    }

    log(`\n${render.icons.ok} ${render.wrap(render.c.green, "Backup complete")}`);
    log("Collections are read separately and can reflect different moments.");
    log(render.kv("Agents", render.wrap(render.c.bold, String(agents.length))));
    log(render.kv("Memories", render.wrap(render.c.bold, String(memories.length))));
    log(render.kv("Souls", render.wrap(render.c.bold, String(souls.length))));
    log(render.kv("Output", render.wrap(render.c.dim, outputPath)));
    log(render.kv("SHA-256", render.wrap(render.c.dim, `${sha256} (${digestPath})`)));
    if (stagingLeft) {
      console.error(`Warning: the staging directory ${stagingLeft.path} could not be removed (${stagingLeft.reason}); remove it by hand.`);
    }
  });

}
