/**
 * `flair federation token`'s PairingToken rollback, against a REAL Harper
 * (flair#1895).
 *
 * The unit tests prove the requests we SEND and the line we print. They cannot
 * prove Harper ACCEPTS the delete: the rollback used to send the singular
 * `hash_value`, which Harper's delete schema refuses with a 400, so the
 * PairingToken outlived the bootstrap user it was minted for. Only a Harper can
 * answer that, so this file forces the add_user failure and then reads the
 * PairingToken table directly.
 *
 * FORCING THE FAILURE. `federation token` makes sure the role
 * `flair_pair_initiator` exists (flair#839), persists the token, then creates a
 * `pair-bootstrap-<prefix>` user with that role. The CLI reaches this Harper
 * through a relay that drops the role when the `add_user` request passes, and
 * forwards the request unchanged: Harper refuses a user whose role is gone — the
 * exact add_user failure the rollback exists for. The test asserts that the role
 * was there to drop, so a run that never reached add_user fails LOUDLY.
 *
 * The CLI is built through the same helper as the #1894 harness
 * (test/helpers/build-cli-once.ts) — one bounded build per process, no second
 * build path. The harness HOME-isolates and sweeps its Harper.
 */

import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHarper, stopHarper, type HarperInstance, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { nodeBin } from "../helpers/node-runtime.js";
import { harperShapedFronts } from "../helpers/harper-shaped-instance.ts";

let harper: HarperInstance;
let front: { url: string; opsUrl: string };
let relay: ReturnType<typeof Bun.serve>;
const fronts = harperShapedFronts();
/** The ids of the pairing roles the relay dropped, one per add_user request. */
const dropped: string[] = [];
const CLI = join(process.cwd(), "dist", "cli.js");
const CHILD_DEADLINE_MS = 20_000;

/** One ops call against the live Harper. */
async function ops(body: Record<string, unknown>): Promise<any> {
  const res = await fetch(`${harper.opsURL.replace(/\/$/, "")}/`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`ops ${String(body.operation)} failed (${res.status}): ${await res.text()}`);
  return await res.json().catch(() => null);
}

/** Every id a table holds, from the one ops read that can say "all". */
async function tokenIds(): Promise<string[]> {
  const parsed = await ops({ operation: "sql", sql: "SELECT id FROM flair.PairingToken" });
  const rows = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.results) ? parsed.results : null;
  if (rows === null) throw new Error(`sql read returned no row array: ${JSON.stringify(parsed)}`);
  return rows.map((r: any) => String(r.id));
}

/** Run the shipped CLI with an isolated HOME; returns stdout+stderr+code. */
async function runCli(args: string[], home: string): Promise<{ code: number | null; out: string }> {
  return await new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      HOME: home,
      FLAIR_URL: front.url,
      FLAIR_TOKEN: "",
      FLAIR_ADMIN_PASS: "",
    };
    const child = spawn(nodeBin({ env }), [CLI, ...args], {
      env,
      timeout: 20_000, // literal so the spawn-budget gate reads a child deadline
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (out += d.toString()));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (signal) {
        // Never echo the CLI's own args verbatim: `--admin-pass <value>` would
        // put a real credential into the failure output.
        const printable = args
          .map((a, i) => (args[i - 1] === "--admin-pass" ? "<redacted>" : a))
          .join(" ");
        reject(
          new Error(
            `cli ${printable} was killed by ${signal} at the ${CHILD_DEADLINE_MS}ms deadline. Output so far:\n${out}`,
          ),
        );
        return;
      }
      resolve({ code, out });
    });
  });
}

describe("federation token rollback (live Harper)", () => {
  beforeAll(async () => {
    ensureCliBuild();
    harper = await startHarper();
    relay = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const body = await req.text();
        if (JSON.parse(body).operation === "add_user") {
          for (const role of await ops({ operation: "list_roles" })) {
            if (role.role !== "flair_pair_initiator") continue;
            await ops({ operation: "drop_role", id: role.id });
            dropped.push(role.id);
          }
        }
        const answer = await fetch(harper.opsURL, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: req.headers.get("authorization") ?? "" },
          body,
          signal: AbortSignal.timeout(20_000),
        });
        return new Response(await answer.text(), { status: answer.status, headers: { "content-type": "application/json" } });
      },
    });
    front = await fronts.pair(harper.httpURL, `http://127.0.0.1:${relay.port}`);
  }, 240_000);

  afterAll(async () => {
    await fronts.stopAll();
    relay?.stop(true);
    if (harper) await stopHarper(harper);
  }, HARPER_STOP_BUDGET_MS);

  test("a forced add_user failure actually deletes the PairingToken it persisted", async () => {
    // Do NOT clear rows this test did not create: when `startHarper()` connects
    // to an external instance, its PairingToken rows are not ours to delete. A
    // sponsored instance starts empty, so a non-empty table here is a setup
    // failure, not something to clear away.
    expect(await tokenIds()).toEqual([]);

    const home = await mkdtemp(join(tmpdir(), "flair-1895-"));
    let res: { code: number | null; out: string };
    try {
      res = await runCli(
        [
          "federation", "token",
          "--target", front.url,
          "--ops-target", front.opsUrl,
          "--admin-user", harper.admin.username,
          "--admin-pass", harper.admin.password,
        ],
        home,
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }

    // The premise of the forced failure: the role was there, and is gone since add_user.
    expect(dropped, res.out).toHaveLength(1);

    // The ORIGINAL failure is what the exit code reflects...
    expect(res.code).not.toBe(0);
    expect(res.out).toContain("Failed to create bootstrap user");
    expect(res.out).toContain("flair_pair_initiator role not found");
    // ...and the rollback is an ADDITIONAL line reporting what it did.
    expect(res.out).toContain("Rolled back pairing token");
    expect(res.out).toContain("Harper confirmed it was deleted");
    expect(res.out).not.toContain("rollback FAILED");

    // The row is GONE: Harper really removed it (the old `hash_value` delete was
    // refused with a 400 and left it here).
    expect(await tokenIds()).toEqual([]);
  }, 90_000);
});