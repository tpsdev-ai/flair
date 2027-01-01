/**
 * restore-replace-keeps-promoted-2664.test.ts — `flair restore --replace`
 * against a REAL Harper and the REAL built CLI (issue #2664).
 *
 * A Memory row whose archived copy carries a promotion verdict is not deleted
 * first. The guard of an ordinary PUT (resources/authority-field-guard.ts)
 * answers HTTP 403 unless the stored row matches the verdict fields sent, so it
 * would refuse the row once the stored one is deleted. The row is kept and sent
 * like any other; the server's other write rules apply to it, too, and restore
 * reports a refusal by id. A row without a verdict is deleted and written as
 * before.
 *
 * Stored verdicts are seeded through the operations API, as the other restore
 * tests do. Build prerequisite: `bun run build && bun run build:cli`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { nodeBin } from "../helpers/node-runtime";
import { tempDir } from "../helpers/temp-dir";
import { HARPER_START_BUDGET_MS, HARPER_STOP_BUDGET_MS, startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";

const CLI = join(process.cwd(), "dist", "cli.js");
const FETCH_LOG_PRELOAD = join(process.cwd(), "test", "helpers", "fetch-request-log-preload.ts");
const CREATED_AT = "2026-09-01T00:00:00.000Z";
const PROMOTION = ["promotionStatus", "promotedAt", "promotedBy", "promotionContentHash"];

type Row = Record<string, any>;

let harper: HarperInstance;
let pauseDir = "";

function assertOwnInstance(h: HarperInstance): void {
  for (const raw of [h.httpURL, h.opsURL]) {
    const u = new URL(raw);
    const port = Number(u.port);
    if (u.hostname !== "127.0.0.1" || !(port > 0) || port === 9925 || port === 9926) {
      throw new Error(`refusing to run against ${u.href}: not this test's ephemeral instance`);
    }
  }
  if (!h.process?.pid || !h.installDir.startsWith(tmpdir())) throw new Error("refusing to run: not an instance this test started");
}

const adminAuth = () => `Basic ${btoa(`${harper.admin.username}:${harper.admin.password}`)}`;

async function op(body: Row): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: adminAuth() },
    body: JSON.stringify({ database: "flair", ...body }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  expect(res.status, `ops ${body.operation}: ${text.slice(0, 300)}`).toBe(200);
  return JSON.parse(text);
}

const insert = async (table: string, ...records: Row[]): Promise<void> => { await op({ operation: "insert", table, records }); };
const storedRow = async (table: string, id: string): Promise<Row | undefined> =>
  (await op({ operation: "search_by_id", table, ids: [id], get_attributes: ["*"] }))[0];

/** The built CLI, with a HOME of its own; `requests` are its requests, "METHOD path". */
async function runCli(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string; requests: string[] }> {
  const home = tempDir("flair-2664-home-");
  const log = join(home, "requests.log");
  const ambient = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(FLAIR_|HARPER_|HDB_|FABRIC_)/.test(name)));
  const env = { ...ambient, HOME: home, USERPROFILE: home, NO_COLOR: "1", FLAIR_ADMIN_PASS: harper.admin.password, FLAIR_TEST_FETCH_LOG: log } as Record<string, string>;
  const [code, stdout, stderr] = await new Promise<[number | null, string, string]>((resolve, reject) => {
    const child = spawn(nodeBin({ env }), ["--import", pathToFileURL(FETCH_LOG_PRELOAD).href, CLI, ...args], { env, timeout: 90_000 });
    let [out, err] = ["", ""];
    child.stdout?.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    child.stderr?.on("data", (chunk: Buffer) => { err += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (exit) => resolve([exit, out, err]));
  });
  const requests = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).map(({ method, path }: Row) => `${method} ${path}`) : [];
  return { code, stdout, stderr, requests };
}

const restore = (path: string, ...flags: string[]) => runCli(["restore", path, "--url", harper.httpURL, ...flags]);

/** A real `flair backup` of `agent`. */
async function backup(name: string, agent: string): Promise<string> {
  const output = join(tempDir("flair-2664-archive-"), name);
  const made = await runCli(["backup", "--url", harper.httpURL, "--ops-target", harper.opsURL, "--agents", agent, "--output", output]);
  expect(made.code, `${made.stdout}${made.stderr}`).toBe(0);
  return output;
}

/** Edit an archive's JSON and rewrite its digest sidecar. */
function rewriteArchive(archivePath: string, mutate: (archive: Row) => void): void {
  const archive = JSON.parse(readFileSync(archivePath, "utf8"));
  mutate(archive);
  const text = `${JSON.stringify(archive, null, 2)}\n`;
  writeFileSync(archivePath, text);
  writeFileSync(`${archivePath}.sha256`, `${createHash("sha256").update(text).digest("hex")}  ${basename(archivePath)}\n`);
}

const hashOf = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
/** A verdict whose content hash binds it to `text`, as the server stamps one. */
const verdict = (text: string, fields: Row = {}): Row =>
  ({ promotionStatus: "approved", promotedAt: CREATED_AT, promotedBy: "reviewer", promotionContentHash: hashOf(text), ...fields });
const memory = (agentId: string, id: string, content: string, fields: Row = {}): Row =>
  ({ id, agentId, content, durability: "persistent", createdAt: CREATED_AT, type: "note", ...fields });

async function seedAgent(id: string): Promise<void> {
  await insert("Agent", { id, name: id, role: "agent", kind: "agent", type: "agent", status: "active", admin: false, publicKey: Buffer.from(randomBytes(32)).toString("base64"), createdAt: CREATED_AT });
}

/** The four promotion fields and the text, as the instance holds them. */
const heldVerdict = async (id: string): Promise<Row> => {
  const row = (await storedRow("Memory", id))!;
  return Object.fromEntries(["content", ...PROMOTION].map((field) => [field, row?.[field] ?? null]));
};
const lines = (text: string): string[] => text.split("\n").filter(Boolean);

beforeAll(async () => {
  if (!existsSync(CLI)) throw new Error("dist/cli.js is missing: run `bun run build:cli` before this file");
  pauseDir = join(mkdtempSync(join(tmpdir(), "flair-2664-pause-")), "pause");
  mkdirSync(pauseDir, { mode: 0o700 });
  harper = await startHarper({ serverEnv: { FLAIR_ENABLE_TEST_FAULT_INJECTION: "1", FLAIR_TEST_PAUSE_DIR: pauseDir } });
  assertOwnInstance(harper);
}, HARPER_START_BUDGET_MS);

afterAll(async () => {
  try {
    if (harper) await stopHarper(harper);
  } finally {
    if (pauseDir) rmSync(join(pauseDir, ".."), { recursive: true, force: true });
  }
}, HARPER_STOP_BUDGET_MS);

const keptLine = (text: string, ids: string[]): string =>
  `  ${text} (${ids.length}): ${ids.join(", ")}`;
const NOT_DELETED = "Memories not deleted, since their archived row carries a promotion verdict, which the server refuses unless the stored row matches the verdict fields sent";

describe("restore --replace and a Memory that carries a promotion verdict", () => {
  test("a stored row with the same verdict is kept, written back and named as not deleted", async () => {
    const agent = "a-same";
    const id = "m-same";
    const text = "kept text of a-same";
    await seedAgent(agent);
    await insert("Memory", memory(agent, id, text, verdict(text)));
    const archivePath = await backup("same.json", agent);
    const before = await heldVerdict(id);
    expect(PROMOTION.every((field) => before[field] !== null)).toBe(true);

    const result = await restore(archivePath, "--replace");

    expect([result.code, result.stderr], result.stdout).toEqual([0, ""]);
    expect(result.stdout).toContain(keptLine(NOT_DELETED, [id]));
    // Not deleted, written, and read back.
    expect(result.requests.filter((request) => request.endsWith(` /Memory/${id}`))).toEqual([`PUT /Memory/${id}`, `GET /Memory/${id}`]);
    expect(await heldVerdict(id)).toEqual(before);
  }, 300_000);

  test("a stored row with a different verdict is kept, its refusal names it, and the stored row is unchanged", async () => {
    const agent = "b-diff";
    const id = "m-diff";
    const text = "text of b-diff";
    await seedAgent(agent);
    await insert("Memory", memory(agent, id, text, verdict(text)));
    const archivePath = await backup("diff.json", agent);
    rewriteArchive(archivePath, (archive) => {
      const row = archive.memories.find((entry: Row) => entry.id === id);
      row.promotedAt = "2025-02-02T00:00:00.000Z";
    });
    const before = await storedRow("Memory", id);
    expect(before?.content).toBe(text);

    const result = await restore(archivePath, "--replace");

    expect(result.code, result.stdout + result.stderr).toBe(1);
    expect(lines(result.stderr)).toEqual([`Error: Memory ${id} (agent ${agent}): PUT failed (HTTP 403)`]);
    expect(result.requests).not.toContain(`DELETE /Memory/${id}`);
    expect(await storedRow("Memory", id)).toEqual(before);
  }, 300_000);

  test("an archived row with one verdict field that has a value and three that are null is kept, whichever field it is; its PUT is refused, and the stored row is unchanged", async () => {
    const agent = "g-one";
    const idOf = (field: string): string => `m-g-${field}`;
    await seedAgent(agent);
    await insert("Memory", ...PROMOTION.map((field) => memory(agent, idOf(field), `text with ${field}`, verdict(`text with ${field}`))));
    const archivePath = await backup("one-field.json", agent);
    let archived: string[] = [];
    rewriteArchive(archivePath, (archive) => {
      archived = archive.memories.map((entry: Row) => entry.id);
      for (const row of archive.memories) for (const field of PROMOTION) if (row.id !== idOf(field)) row[field] = null;
    });
    expect([...archived].sort()).toEqual(PROMOTION.map(idOf).sort());
    const held = () => Promise.all(archived.map((id) => storedRow("Memory", id)));
    const before = await held();
    expect(before.map((row) => row?.id)).toEqual(archived);

    const result = await restore(archivePath, "--replace");

    expect(result.code, result.stdout + result.stderr).toBe(1);
    expect(lines(result.stderr).sort()).toEqual(archived.map((id) => `Error: Memory ${id} (agent ${agent}): PUT failed (HTTP 403)`).sort());
    expect(result.stdout).toContain(keptLine(NOT_DELETED, archived));
    expect(result.requests.filter((request) => request.startsWith("DELETE "))).toEqual([]);
    expect(await held()).toEqual(before);
  }, 300_000);
});

describe("a dry run and a Memory that carries a promotion verdict", () => {
  test("--replace --dry-run names the Memory that is not deleted and writes nothing; --merge --dry-run does not name it", async () => {
    const agent = "h-dry";
    const id = "m-h-dry";
    const text = "text of h-dry";
    await seedAgent(agent);
    await insert("Memory", memory(agent, id, text, verdict(text)));
    const archivePath = await backup("dry-run.json", agent);

    const replace = await restore(archivePath, "--replace", "--dry-run");
    expect([replace.code, replace.stderr], replace.stdout).toEqual([0, ""]);
    expect(replace.stdout).toContain(keptLine(NOT_DELETED, [id]));
    expect(replace.requests.filter((request) => /^(PUT|PATCH|DELETE) /.test(request))).toEqual([]);

    const merge = await restore(archivePath, "--merge", "--dry-run");
    expect([merge.code, merge.stderr], merge.stdout).toEqual([0, ""]);
    expect(merge.stdout).not.toContain(NOT_DELETED);
  }, 300_000);
});

describe("restore --replace and a Memory with no stored row", () => {
  test("the kept row's write is refused and named, and a row without a verdict is written back", async () => {
    const agent = "c-absent";
    const plain = "m-c-plain";
    const plainText = "a note of c-absent";
    const id = "m-absent";
    const text = "an archived note that is not stored";
    await seedAgent(agent);
    await insert("Memory", memory(agent, plain, plainText));
    const archivePath = await backup("absent.json", agent);
    rewriteArchive(archivePath, (archive) => {
      archive.memories.push({ ...memory(agent, id, text, verdict(text)), contentHash: hashOf(text) });
    });

    const result = await restore(archivePath, "--replace");

    expect(result.code, result.stdout + result.stderr).toBe(1);
    expect(lines(result.stderr)).toEqual([`Error: Memory ${id} (agent ${agent}): PUT failed (HTTP 403)`]);
    expect(result.stdout).toContain(keptLine(NOT_DELETED, [id]));
    expect(result.requests).not.toContain(`DELETE /Memory/${id}`);
    expect(await storedRow("Memory", id)).toBeUndefined();
    expect((await heldVerdict(plain)).content).toBe(plainText);
  }, 300_000);

  test("an archived Memory without a verdict is deleted and written back, also when its four verdict fields are there and null", async () => {
    const agent = "d-plain";
    const ids = ["m-d-plain", "m-d-nulls"];
    await seedAgent(agent);
    await insert("Memory", ...ids.map((id) => memory(agent, id, `a note of ${id}`)));
    const before = await Promise.all(ids.map(heldVerdict));
    const archivePath = await backup("plain.json", agent);
    rewriteArchive(archivePath, (archive) => {
      const row = archive.memories.find((entry: Row) => entry.id === "m-d-nulls");
      for (const field of PROMOTION) row[field] = null;
    });

    const result = await restore(archivePath, "--replace");

    expect([result.code, result.stderr], result.stdout).toEqual([0, ""]);
    expect(result.stdout).not.toContain(NOT_DELETED);
    for (const id of ids) {
      expect(result.requests).toContain(`DELETE /Memory/${id}`);
      expect(result.requests).toContain(`PUT /Memory/${id}`);
    }
    expect(await Promise.all(ids.map(heldVerdict))).toEqual(before);
  }, 300_000);
});

describe("restore --replace counts a kept Memory in the Soul write-rule check", () => {
  test("a kept row whose content is a Soul's value stops the run before any delete", async () => {
    const agent = "e-soul";
    const kept = "m-e-keep";
    const deleted = "m-e-del";
    const soulId = `${agent}:style`;
    const value = "shared claim of e-soul";
    await seedAgent(agent);
    await insert("Memory", memory(agent, kept, value, verdict(value)), memory(agent, deleted, "another note of e-soul"));
    await insert("Soul", { id: soulId, agentId: agent, key: "style", value, createdAt: CREATED_AT });
    const archivePath = await backup("soul.json", agent);

    const result = await restore(archivePath, "--replace");

    expect(result.code, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).not.toContain("Deleting existing data");
    expect(result.stderr).toContain(`Soul ${soulId}`);
    expect(result.stderr).toContain("soul_value_is_learned_content");
    expect(result.requests.filter((request) => request.startsWith("DELETE "))).toEqual([]);
    expect((await storedRow("Soul", soulId))?.value).toBe(value);
    expect((await heldVerdict(kept)).content).toBe(value);
    expect((await storedRow("Memory", deleted))?.content).toBe("another note of e-soul");
  }, 300_000);
});

const POINT = "memory-delete-pre";
const markerPath = (name: string): string => join(pauseDir, `${name}.${POINT}`);
/** Holds the next Memory DELETE of this instance at its pre-delete pause, runs `during` there, and lets it go on. */
async function heldDelete<T>(run: () => Promise<T>, during: () => Promise<void>): Promise<T> {
  for (const name of ["arm", "claimed", "paused", "go", "released"]) rmSync(markerPath(name), { force: true });
  writeFileSync(markerPath("arm"), "");
  const running = run();
  try {
    let waiting = false;
    for (let i = 0; i < 800 && !waiting; i++) {
      if (existsSync(markerPath("paused"))) waiting = true;
      else await Bun.sleep(25);
    }
    expect(waiting, "the Memory DELETE was never paused").toBe(true);
    await during();
  } finally {
    writeFileSync(markerPath("go"), "");
  }
  return running;
}

describe("restore --replace does not write back a kept row", () => {
  test("a kept row is not written back after a DELETE fails", async () => {
    const agent = "f-owner";
    const kept = "m-f-keep";
    const plain = "m-f-plain";
    const keptText = "kept text of f-owner";
    const plainText = "plain note of f-owner";
    await seedAgent(agent);
    await insert("Memory", memory(agent, kept, keptText, verdict(keptText)), memory(agent, plain, plainText));
    const archivePath = await backup("write-back.json", agent);
    const before = await heldVerdict(kept);

    const result = await heldDelete(() => restore(archivePath, "--replace"), async () => {
      // A replacement of the row this DELETE was about to remove: the removal is
      // then refused with 409 stored_row_changed.
      await op({ operation: "upsert", table: "Memory", records: [{ ...memory(agent, plain, plainText), instanceToken: "written-while-the-delete-ran" }] });
    });

    expect(result.code, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toContain("a Memory DELETE failed");
    expect(result.stderr).toContain(`Memory ${plain} (agent ${agent})`);
    expect(result.stdout).not.toContain("Restore complete");
    expect(result.requests).toContain(`DELETE /Memory/${plain}`);
    expect(result.requests.filter((request) => request === `DELETE /Memory/${kept}`)).toEqual([]);
    expect(result.requests.filter((request) => request.startsWith("PUT /Memory/"))).toEqual([]);
    expect(await heldVerdict(kept)).toEqual(before);
  }, 300_000);
});
