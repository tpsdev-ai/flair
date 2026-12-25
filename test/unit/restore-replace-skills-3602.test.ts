/**
 * restore-replace-skills-3602.test.ts — `flair restore --replace` stops before
 * any request when the archive holds a skill other than the shipped
 * `skill:using-flair` (flair#3602, src/commands/restore.ts).
 *
 * Each case runs src/commands/restore.ts in a child process on a real archive
 * with its sidecar. `fetch` is replaced by a recorder that answers like a
 * Flair that holds the archived agent and nothing else, so "no request" means
 * that nothing was written or deleted, and
 * every stopped case is also a replace into an instance without the skills.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../helpers/temp-dir.ts";

const commandPath = join(import.meta.dirname, "../../src/commands/restore.ts");
const commanderPath = join(import.meta.dirname, "../../node_modules/commander/index.js");
const CREATED_AT = "2026-10-01T00:00:00.000Z";
const CASE_BUDGET_MS = 60_000;

type Row = Record<string, unknown>;
const AGENT: Row = { id: "flint", name: "Flint" };
const NOTE: Row = { id: "m1", agentId: "flint", content: "a note", tags: ["note"], createdAt: CREATED_AT };
const skill = (id: string, fields: Row = {}): Row =>
  ({ id, agentId: "flint", content: `how to ${id}`, trigger: `when ${id}`, tags: ["skill"], createdAt: CREATED_AT, ...fields });

async function restore(memories: Row[], ...flags: string[]) {
  const dir = tempDir("flair-restore-skills-3602-");
  const archivePath = join(dir, "archive.json");
  const text = JSON.stringify({
    version: 1, createdAt: CREATED_AT, source: "http://source.invalid", agents: [AGENT],
    souls: [{ id: "flint:identity", agentId: "flint", key: "identity", value: "Flint" }], memories,
  });
  writeFileSync(archivePath, text);
  writeFileSync(`${archivePath}.sha256`, `${createHash("sha256").update(text).digest("hex")}  archive.json\n`);
  const callsPath = join(dir, "calls.json");
  const driver = join(dir, "driver.ts");
  writeFileSync(driver, `
    import { Command } from ${JSON.stringify(commanderPath)};
    import { bindCli, register } from ${JSON.stringify(commandPath)};
    import { writeFileSync } from "node:fs";
    const calls = [];
    const rows = new Map([["/Agent/flint", ${JSON.stringify(AGENT)}]]);
    writeFileSync(${JSON.stringify(callsPath)}, "[]");
    globalThis.fetch = async (url, options = {}) => {
      const path = decodeURIComponent(new URL(String(url)).pathname);
      const method = options.method ?? "GET";
      calls.push(method + " " + path);
      writeFileSync(${JSON.stringify(callsPath)}, JSON.stringify(calls));
      if (method === "PUT") rows.set(path, JSON.parse(options.body));
      if (method === "DELETE") rows.delete(path);
      if (method === "GET" && path === "/Memory") return Response.json([]);
      if (method === "GET" && path.startsWith("/AdminMemoryCandidates/")) return Response.json({ candidates: [], hasMore: false });
      if (method !== "GET") return new Response(null, { status: 204 });
      return rows.has(path) ? Response.json(rows.get(path)) : new Response(null, { status: 404 });
    };
    bindCli({
      credentialOpsUrl: () => "https://restore.invalid:9925",
      resolveHttpPort: () => { throw new Error("unexpected port lookup"); },
    });
    const program = new Command();
    register(program);
    await program.parseAsync(["restore", ${JSON.stringify(archivePath)}, "--url", "https://restore.invalid", "--admin-pass", "fixture", ...${JSON.stringify(flags)}], { from: "user" });
  `);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(FLAIR_|HARPER_|HDB_|FABRIC_)/.test(key)));
  const child = Bun.spawn([process.execPath, driver], { env: { ...env, HOME: dir, USERPROFILE: dir }, stdout: "pipe", stderr: "pipe", timeout: 30_000 });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  return { stdout, stderr, exitCode, calls: JSON.parse(readFileSync(callsPath, "utf8")) as string[] };
}

function stopped(result: Awaited<ReturnType<typeof restore>>, skills: string): void {
  expect(result.calls).toEqual([]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain(`Error: the archive holds ${skills}, and this version cannot write a skill back after --replace has deleted it. Restore stopped before any write or delete; nothing was changed.\n`);
  expect(result.stderr).toContain("Run the restore without --replace, also into an instance that does not hold these skills: it deletes no skill.");
  expect(result.stdout).not.toContain("complete");
}

describe("flair restore --replace keeps the skills of the instance (#3602)", () => {
  test("a skill that was never changed stops the replace", async () => {
    stopped(await restore([NOTE, skill("deploy")], "--replace"), "1 skill (deploy)");
  }, CASE_BUDGET_MS);

  test("a removed skill, closed versions only, stops the replace", async () => {
    stopped(await restore([skill("gone", { validTo: CREATED_AT, skillSubjectId: "gone" })], "--replace"), "1 skill (gone)");
  }, CASE_BUDGET_MS);

  test("the versions of one skill count once, under the id of the first one", async () => {
    stopped(await restore([
      skill("v1", { validTo: CREATED_AT, skillSubjectId: "v1" }), skill("v2", { supersedes: "v1", skillSubjectId: "v1" }), skill("other"),
    ], "--replace"), "2 skills (v1, other)");
  }, CASE_BUDGET_MS);

  test("a dry run stops as well", async () => {
    stopped(await restore([NOTE, skill("deploy")], "--replace", "--dry-run"), "1 skill (deploy)");
  }, CASE_BUDGET_MS);

  test("five ids are named, escaped, and the rest is counted", async () => {
    const ids = ["a\u001b[2Kb", "s2", "s3", "s4", "s5", "s6", "s7"];
    stopped(await restore(ids.map((id) => skill(id)), "--replace"), "7 skills (a\\u{1b}[2Kb, s2, s3, s4, s5 and 2 more)");
  }, CASE_BUDGET_MS);

  test("the shipped skill beside a skill does not hide it, and is not named", async () => {
    stopped(await restore([skill("skill:using-flair"), skill("deploy")], "--replace"), "1 skill (deploy)");
  }, CASE_BUDGET_MS);

  for (const [name, row] of [
    ["only the shipped skill", skill("skill:using-flair")],
    ["no skill", NOTE],
    ["tags that are null", { ...NOTE, tags: null }],
    ["a tag that only contains the word", { ...NOTE, tags: ["skills", "my skill"] }],
  ] as [string, Row][]) {
    test(`${name}: the replace runs as before`, async () => {
      const result = await restore([row], "--replace");
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.calls).toContain(`DELETE /Memory/${row.id}`);
      expect(result.calls).toContain(`PUT /Memory/${row.id}`);
      expect(result.stdout).toContain("Restore complete");
    }, CASE_BUDGET_MS);
  }

  test("tags that are no list are refused with the archive, before any request", async () => {
    const result = await restore([{ ...NOTE, tags: "skill" }], "--replace");
    expect(result.calls).toEqual([]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("tags");
    expect(result.stderr).not.toContain("this version cannot write a skill back");
  }, CASE_BUDGET_MS);

  test("without --replace the skill is sent as before, and nothing is deleted", async () => {
    const result = await restore([skill("deploy")]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.calls).toContain("PUT /Memory/deploy");
    expect(result.calls.filter((call) => call.startsWith("DELETE "))).toEqual([]);
  }, CASE_BUDGET_MS);
});
