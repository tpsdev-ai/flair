/**
 * restore-replace-skills-3602.test.ts — `flair restore` and skills, against a
 * REAL Harper and the REAL built CLI (flair#3602).
 *
 * The instance holds a skill that was never changed, one that was updated, one
 * that was removed, a note and a Soul. `--replace` with the instance's own
 * backup stops before it sends a request, and every row stays as it was; it
 * stops as well when the instance does not hold the skills. The rest holds the
 * message to its word: without `--replace` every open skill stays open, and of
 * the missing skills only the never changed one is added. The shipped skill
 * does not stop `--replace`; it is deleted and written back.
 *
 * Build prerequisite: `bun run build && bun run build:cli`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import nacl from "tweetnacl";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { SEED_SKILL_ID } from "../../src/lib/skill-seed";
import { nodeBin } from "../helpers/node-runtime";
import { tempDir } from "../helpers/temp-dir";
import { HARPER_START_BUDGET_MS, HARPER_STOP_BUDGET_MS, startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";

const CLI = join(process.cwd(), "dist", "cli.js");
const FETCH_LOG_PRELOAD = join(process.cwd(), "test", "helpers", "fetch-request-log-preload.ts");
const CREATED_AT = "2026-10-01T00:00:00.000Z";
const AGENT = "skill-owner";
const agentKeys = nacl.sign.keyPair();

type Row = Record<string, any>;
let harper: HarperInstance;
/** Holds the archive for the whole file: tempDir() is emptied after each case. */
let scratch = "";
let archive = "";
let backedUp: Row[] = [];

const adminAuth = () => `Basic ${btoa(`${harper.admin.username}:${harper.admin.password}`)}`;

async function send(url: string, method: string, body?: unknown, authorization = adminAuth()): Promise<any> {
  const res = await fetch(url, {
    method, headers: { "Content-Type": "application/json", Authorization: authorization },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  expect(res.status, `${method} ${new URL(url).pathname}: ${text.slice(0, 300)}`).toBeLessThan(300);
  return text ? JSON.parse(text) : null;
}
/** The agent reports a use of a memory; the server counts it and marks the row. */
const use = (memoryId: string): Promise<any> => {
  const [ts, nonce] = [String(Date.now()), randomUUID()];
  const signature = nacl.sign.detached(new TextEncoder().encode(`${AGENT}:${ts}:${nonce}:POST:/RecordUsage`), agentKeys.secretKey);
  return send(`${harper.httpURL}/RecordUsage`, "POST", { memoryIds: [memoryId] }, `TPS-Ed25519 ${AGENT}:${ts}:${nonce}:${Buffer.from(signature).toString("base64")}`);
};
const op = (body: Row): Promise<any> => send(harper.opsURL, "POST", { database: "flair", ...body });
const rows = async (table: string): Promise<Row[]> =>
  (await op({ operation: "search_by_value", table, search_attribute: "id", search_value: "*", get_attributes: ["*"] }))
    .sort((a: Row, b: Row) => (a.id < b.id ? -1 : 1));
const everyRow = async (): Promise<Record<string, Row[]>> =>
  Object.fromEntries(await Promise.all(["Agent", "Soul", "Memory", "InstructionVersion"].map(async (table) => [table, await rows(table)])));
/** The texts of the skills that have an open version. */
const openSkills = async (): Promise<string[]> =>
  (await rows("Memory")).filter((row) => row.tags?.includes("skill") && !row.validTo).map((row) => row.content).sort();

async function flair(...args: string[]): Promise<{ code: number | null; stdout: string; stderr: string; requests: string[] }> {
  const home = tempDir("flair-3602-home-");
  const log = join(home, "requests.log");
  const passFile = join(home, "admin-pass");
  writeFileSync(passFile, `${harper.admin.password}\n`, { mode: 0o600 });
  const ambient = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(FLAIR_|HARPER_|HDB_|FABRIC_)/.test(key)));
  const env = { ...ambient, HOME: home, USERPROFILE: home, NO_COLOR: "1", FLAIR_TEST_FETCH_LOG: log } as Record<string, string>;
  const [code, stdout, stderr] = await new Promise<[number | null, string, string]>((resolve, reject) => {
    const child = spawn(nodeBin({ env }), ["--import", pathToFileURL(FETCH_LOG_PRELOAD).href, CLI, ...args, "--url", harper.httpURL, "--admin-pass-file", passFile], { env, timeout: 90_000 });
    let [out, err] = ["", ""];
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.on("error", reject);
    child.on("close", (exit) => resolve([exit, out, err]));
  });
  const requests = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).map(({ method, path }) => `${method} ${decodeURIComponent(path)}`) : [];
  return { code, stdout, stderr, requests };
}

const skill = (id: string, content: string): Row =>
  ({ id, agentId: AGENT, content, trigger: `when you need ${id}`, summary: id, tags: ["skill"], durability: "persistent", visibility: "shared", metadata: JSON.stringify({ name: id }), createdAt: CREATED_AT });

beforeAll(async () => {
  if (!existsSync(CLI)) throw new Error("dist/cli.js is missing: run `bun run build:cli` before this file");
  if (process.env.HARPER_HTTP_URL) throw new Error("requires an isolated Harper; unset HARPER_HTTP_URL");
  harper = await startHarper();
  for (const raw of [harper.httpURL, harper.opsURL]) {
    const url = new URL(raw);
    if (url.hostname !== "127.0.0.1" || url.port === "9925" || url.port === "9926" || !harper.installDir.startsWith(tmpdir())) throw new Error(`refusing to run against ${url.href}`);
  }
  await op({ operation: "insert", table: "Agent", records: [{ id: AGENT, name: AGENT, role: "agent", publicKey: Buffer.from(agentKeys.publicKey).toString("base64url"), createdAt: CREATED_AT }] });
  const memory = `${harper.httpURL}/Memory`;
  await send(`${memory}/note`, "PUT", { id: "note", agentId: AGENT, content: "a note", durability: "persistent", createdAt: CREATED_AT });
  await send(`${harper.httpURL}/Soul/${AGENT}:style`, "PUT", { id: `${AGENT}:style`, agentId: AGENT, key: "style", value: "calm", createdAt: CREATED_AT });
  for (const id of ["same", "updated", "removed"]) await send(`${memory}/${id}`, "PUT", skill(id, `${id}, first text`));
  await send(`${memory}/updated`, "PUT", skill("updated", "updated, second text"));
  await send(`${memory}/removed`, "DELETE");
  scratch = mkdtempSync(join(tmpdir(), "flair-3602-archive-"));
  archive = join(scratch, "archive.json");
  const backup = await flair("backup", "--ops-target", harper.opsURL, "--output", archive);
  expect(backup.code, backup.stdout + backup.stderr).toBe(0);
  backedUp = JSON.parse(readFileSync(archive, "utf8")).memories;
}, HARPER_START_BUDGET_MS + 240_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  if (scratch) rmSync(scratch, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

describe("flair restore and the skills of the instance (#3602)", () => {
  test("--replace with the instance's own backup sends nothing and changes no row", async () => {
    // The archive holds what the message is about: an open and a closed version of one skill, and a removed one.
    expect(backedUp.filter((row) => row.tags?.includes("skill")).map((row) => Boolean(row.validTo)).sort()).toEqual([false, false, true, true]);
    const before = await everyRow();
    expect(before.InstructionVersion!.length).toBeGreaterThan(0);
    for (const flags of [["--replace"], ["--replace", "--dry-run"]]) {
      const result = await flair("restore", archive, ...flags);
      expect(result.code, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toContain("the archive holds 3 skills (");
      expect(result.stderr).toContain("nothing was changed.");
      expect(result.requests).toEqual([]);
      expect(await everyRow()).toEqual(before);
    }
  }, 240_000);

  test("without --replace every open skill stays open and nothing is deleted", async () => {
    const before = await openSkills();
    expect(before).toEqual(["same, first text", "updated, second text"]);
    const result = await flair("restore", archive);
    // The request log works: the same recorder that stayed empty above names these writes.
    expect(result.requests, result.stdout + result.stderr).toContain("PUT /Memory/same");
    expect(result.requests.filter((request) => request.startsWith("DELETE "))).toEqual([]);
    expect(await openSkills()).toEqual(before);
    // The closed versions are reported.
    expect(result.code).toBe(1);
    for (const row of backedUp.filter((memory) => memory.validTo)) expect(result.stderr).toContain(`Memory ${row.id} (agent ${AGENT}): PUT failed (HTTP 400)`);
  }, 240_000);

  test("into an instance without the skills: --replace stops, and without it only the never changed skill comes back", async () => {
    await op({ operation: "delete", table: "Memory", ids: (await rows("Memory")).map((row) => row.id) });
    // --replace stops here too, although it would delete nothing, and names the way to go.
    const before = await everyRow();
    expect(before.Memory).toEqual([]);
    const replaced = await flair("restore", archive, "--replace");
    expect(replaced.code, replaced.stdout + replaced.stderr).toBe(1);
    expect(replaced.stderr).toContain("Run the restore without --replace, also into an instance that does not hold these skills");
    expect(replaced.requests).toEqual([]);
    expect(await everyRow()).toEqual(before);

    const result = await flair("restore", archive);
    expect(await openSkills()).toEqual(["same, first text"]);
    expect(result.code).toBe(1);
    for (const row of backedUp.filter((memory) => memory.tags?.includes("skill") && memory.id !== "same")) expect(result.stderr).toContain(`Memory ${row.id} (agent ${AGENT}): PUT failed`);
  }, 240_000);

  test("the shipped skill does not stop --replace: it is deleted and written back", async () => {
    await op({ operation: "delete", table: "Memory", ids: (await rows("Memory")).map((row) => row.id) });
    // As `flair init` stores it: under the fixed id, owned by the operator. The second text is what an upgrade does.
    for (const text of ["shipped, first text", "shipped, second text"]) {
      await send(`${harper.httpURL}/Memory/${SEED_SKILL_ID}`, "PUT", { ...skill(SEED_SKILL_ID, text), agentId: harper.admin.username, metadata: JSON.stringify({ name: "using-flair" }) });
    }
    // An edit and a counted use leave fields on the row that only the server may set.
    await use(SEED_SKILL_ID);
    expect((await rows("Memory"))[0]!.writeBackWriteId).toBeString();
    const own = join(scratch, "shipped.json");
    const backup = await flair("backup", "--ops-target", harper.opsURL, "--output", own);
    expect(backup.code, backup.stdout + backup.stderr).toBe(0);
    expect(JSON.parse(readFileSync(own, "utf8")).memories.map((row: Row) => row.id)).toEqual([SEED_SKILL_ID]);

    const result = await flair("restore", own, "--replace");
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const path = `/Memory/${SEED_SKILL_ID}`;
    expect(result.requests.filter((request) => request === `DELETE ${path}` || request === `PUT ${path}`)).toEqual([`DELETE ${path}`, `PUT ${path}`]);
    expect(await openSkills()).toEqual(["shipped, second text"]);
  }, 240_000);
});
