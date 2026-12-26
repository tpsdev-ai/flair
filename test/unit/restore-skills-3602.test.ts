/**
 * restore-skills-3602.test.ts — flair#3602: what `flair restore` sends for the archived skills, what it says and how it
 * ends, also for answers that a real Harper gives only by chance: an older server, another write in the way, no answer.
 * What the server stores is in test/integration/restore-skills-3602.test.ts.
 *
 * The command runs in a child process; `fetch` is a small Flair in memory. If no answer is given for a skill, a check
 * says `stored` until the skill has been written, and `unchanged` afterwards. An answer with an outcome names the skill's
 * subject, unless it is given another one.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { splitSkills } from "../../src/lib/restore-skills.ts";
import { tempDir } from "../helpers/temp-dir.ts";

const commandPath = join(import.meta.dirname, "../../src/commands/restore.ts");
const commanderPath = join(import.meta.dirname, "../../node_modules/commander/index.js");
const AT = "2026-10-01T00:00:00.000Z";
const CASE_BUDGET_MS = 60_000;

type Row = Record<string, any>;
/** One answer of POST /RestoreSkill. `none`: the connection ends without one. */
type Answer = { status?: number; body?: Row; none?: boolean } | null;
const FLINT: Row = { id: "flint", name: "Flint", role: "agent", publicKey: "pending", createdAt: AT };
const NOTE: Row = { id: "note", agentId: "flint", content: "a note", tags: ["note"], createdAt: AT };
const SHIPPED = "skill:using-flair";
const skill = (id: string, fields: Row = {}): Row =>
  ({ id, agentId: "flint", content: `how to ${id}`, trigger: `when ${id}`, tags: ["skill"], metadata: JSON.stringify({ name: `n-${id}` }), createdAt: AT, embedding: [0.1], embeddingModel: "m", ...fields });
const closed = (id: string, fields: Row = {}): Row => skill(id, { validTo: AT, ...fields });
const says = (outcome: string, more: Row = {}): Answer => ({ body: { outcome, written: [], closed: [], sameName: [], redacted: [], flagged: [], ...more } });
const refuses = (status: number, error?: string, more: Row = {}): Answer => ({ status, body: error === undefined ? undefined : { error, ...more } });

interface Options { memories: Row[]; answers?: Record<string, Answer[]>; flags?: string[]; agents?: Row[]; live?: Row[]; souls?: Row[]; here?: Row[] | Answer; refuseAgents?: boolean; reread?: Record<string, Row> }
async function restore({ memories, answers = {}, flags = [], agents = [FLINT], live = [FLINT], souls = [], here = [], refuseAgents = false, reread = {} }: Options) {
  const dir = tempDir("flair-restore-skills-3602-");
  const text = JSON.stringify({ version: 1, createdAt: AT, source: "http://source.invalid", agents, souls, memories });
  writeFileSync(join(dir, "a.json"), text);
  writeFileSync(join(dir, "a.json.sha256"), `${createHash("sha256").update(text).digest("hex")}  a.json\n`);
  const callsPath = join(dir, "calls.json");
  writeFileSync(callsPath, "[]");
  writeFileSync(join(dir, "driver.ts"), `
    import { Command } from ${JSON.stringify(commanderPath)};
    import { bindCli, register } from ${JSON.stringify(commandPath)};
    import { writeFileSync } from "node:fs";
    const answers = ${JSON.stringify(answers)};
    const rows = new Map(${JSON.stringify(live.map((row) => [`/Agent/${row.id}`, row]))});
    const here = ${JSON.stringify(here)};
    if (Array.isArray(here)) for (const row of here) rows.set("/Memory/" + row.id, row);
    const stored = new Set();
    // What a GET of a memory answers instead of the stored fields.
    const reread = ${JSON.stringify(Object.fromEntries(Object.entries(reread).map(([id, fields]) => [`/Memory/${id}`, fields])))};
    const calls = [];
    // The error lines and the requests, in one order.
    const record = (call) => { calls.push(call); writeFileSync(${JSON.stringify(callsPath)}, JSON.stringify(calls)); };
    const print = console.error;
    console.error = (line) => { record({ line }); print(line); };
    const plan = (outcome, body) => ({ outcome, subjectId: body.versions[0].skillSubjectId || body.versions[0].id, written: outcome === "stored" ? body.versions.map((row) => row.id) : [], closed: [], sameName: [], redacted: [], flagged: [] });
    globalThis.fetch = async (url, init = {}) => {
      const path = decodeURIComponent(new URL(String(url)).pathname);
      const method = init.method ?? "GET";
      const body = init.body === undefined ? undefined : JSON.parse(init.body);
      record({ method, path, body });
      if (path === "/RestoreSkill") {
        const subject = body.versions[0].skillSubjectId || body.versions[0].id;
        const named = (answer) => (answer?.outcome === undefined ? answer : { subjectId: subject, ...answer });
        const answer = (answers[subject] ?? []).shift();
        if (answer?.none) throw new Error("the connection ended");
        if (answer) return new Response(answer.body === undefined ? "Not found" : JSON.stringify({ ...named(answer.body), ...(answer.body.plan && { plan: named(answer.body.plan) }) }), { status: answer.status ?? 200 });
        const outcome = stored.has(subject) ? "unchanged" : "stored";
        const known = rows.has("/Agent/" + body.versions[0].agentId) || (body.operatorOwned && body.versions[0].agentId === "admin");
        if (known && !body.check) {
          stored.add(subject);
          for (const row of body.versions) rows.set("/Memory/" + row.id, { ...row, embedding: row.trigger === "computed" ? [0.5] : row.trigger === "lost" ? null : row.embedding });
        }
        return known ? Response.json(plan(outcome, body)) : Response.json({ error: "agent_not_found", id: body.versions[0].agentId, plan: body.check ? plan(outcome, body) : undefined }, { status: 404 });
      }
      if (path === "/AgentAdminMutation" && body.op === "prepare") return Response.json({ ...body, protocol: 1, mode: null, version: null });
      if (path === "/AgentAdminMutation") {
        if (${refuseAgents}) return Response.json({ error: "invalid_agent" }, { status: 400 });
        rows.set("/Agent/" + body.id, body.agent);
        return Response.json({ op: body.op, effect: "inserted" });
      }
      if (method === "GET" && path === "/Memory" && here.none) throw new Error("the connection ended");
      if (method === "GET" && path === "/Memory") return Array.isArray(here) ? Response.json(here) : new Response(JSON.stringify(here.body), { status: here.status ?? 200 });
      if (method === "GET" && path.startsWith("/AdminMemoryCandidates/")) return Response.json({ candidates: [], hasMore: false });
      if (${refuseAgents} && method === "PUT" && path.startsWith("/Agent/")) return Response.json({ error: "invalid_agent" }, { status: 400 });
      if (method === "PUT") rows.set(path, body);
      if (method === "DELETE") rows.delete(path);
      if (method !== "GET") return new Response(null, { status: 204 });
      if (rows.get(path)?.trigger === "no text") return new Response("no JSON");
      return rows.has(path) ? Response.json({ ...rows.get(path), ...reread[path] }, { status: rows.get(path).trigger === "unread" ? 500 : 200 }) : new Response(null, { status: 404 });
    };
    bindCli({ credentialOpsUrl: () => "https://restore.invalid:9925", resolveHttpPort: () => { throw new Error("unexpected port lookup"); } });
    const program = new Command();
    register(program);
    await program.parseAsync(["restore", ${JSON.stringify(join(dir, "a.json"))}, "--url", "https://restore.invalid", "--admin-pass", "fixture", ...${JSON.stringify(flags)}], { from: "user" });
  `);
  const ambient = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(FLAIR_|HARPER_|HDB_|FABRIC_)/.test(key)));
  const child = Bun.spawn([process.execPath, join(dir, "driver.ts")], { env: { ...ambient, HOME: dir, USERPROFILE: dir, NO_COLOR: "1" }, stdout: "pipe", stderr: "pipe", timeout: 30_000 });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const calls: { method: string; path: string; body?: any; line?: string }[] = JSON.parse(readFileSync(callsPath, "utf8"));
  // Every request that can write, a skill by the id that its versions share, and every error line.
  const order = calls.filter(({ method, body, line }) => (line === undefined ? method !== "GET" && body?.op !== "prepare" : !line.startsWith("Notice: ")))
    .map(({ method, path, body, line }) => ({ line, write: path === "/RestoreSkill" ? `${body.check ? "check" : "write"} ${body.versions[0].skillSubjectId || body.versions[0].id}` : `${method} ${path}` }));
  const sent = calls.filter(({ path }) => path === "/RestoreSkill").map(({ body }) => body);
  return {
    stdout, code, sent,
    /** The plan's lines about skills, and the ones after it. */
    lines: stdout.split("\n").filter((line) => /^ {2}\S.*\(\d+\): /.test(line)).map((line) => line.trim()),
    errors: stderr.split("\n").filter((line) => line !== "" && !line.startsWith("Notice: ")),
    writes: order.filter(({ line }) => line === undefined).map(({ write }) => write),
    order: order.map(({ line, write }) => line ?? write),
  };
}
type Result = Awaited<ReturnType<typeof restore>>;
/** Nothing but checks was sent, and the command failed with these errors. */
function stopped(result: Result, ...errors: string[]): void {
  expect(result.writes.filter((write) => !write.startsWith("check "))).toEqual([]);
  expect(result.errors).toEqual(errors);
  expect(result.code).toBe(1);
  expect(result.stdout).not.toContain("omplete");
}
const CORRECTED = "obtain a corrected archive with a matching digest or a fresh approval, then re-run";
const NOTHING_DELETED = "Error: the replace stopped before any delete. No rows were deleted.";
const NOTHING_WRITTEN = "Error: the restore stopped before any write. No rows were changed.";
const summary = (result: Result): string | undefined => result.stdout.split("\n").find((line) => line.includes("Skills restored"))?.replace(/\s+/g, " ").trim();

describe("which rows are one skill", () => {
  const ids = (rows: Row[]) => {
    const { skills, memories } = splitSkills(rows);
    return [skills.map(({ id, versions }) => [id, ...versions.map((row) => row.id)]), memories.map((row) => row.id)];
  };
  test("the rows with one skillSubjectId, under the name of the open one; other memories stay by themselves", () => {
    expect(ids([closed("v1", { skillSubjectId: "v1" }), NOTE, skill("v2", { skillSubjectId: "v1", supersedes: "v1" }), skill("other")]))
      .toEqual([[["n-v2 [v1]", "v1", "v2"], ["n-other [other]", "other"]], ["note"]]);
  });
  test("a row without skillSubjectId has its own id as the subject", () => {
    expect(ids([closed("v1"), skill("v2", { skillSubjectId: "v1", supersedes: "v1" }), skill("v3", { skillSubjectId: null, supersedes: "v0" })]))
      .toEqual([[["n-v2 [v1]", "v1", "v2"], ["n-v3 [v3]", "v3"]], []]);
  });
  test("the shipped skill is a skill like the others, and a memory without the tag is none, whatever its id", () => {
    expect(ids([skill(SHIPPED), closed("mine", { skillSubjectId: SHIPPED, supersedes: SHIPPED })])).toEqual([[[`n-${SHIPPED} [${SHIPPED}]`, SHIPPED, "mine"]], []]);
    expect(ids([{ ...NOTE, id: SHIPPED }])).toEqual([[], [SHIPPED]]);
  });
  test("a skill without a name, or whose name is its id, is named by the id; a removed one has no open name", () => {
    const { skills } = splitSkills([skill("a", { metadata: null }), skill("b", { metadata: '{"name":"b"}' }), closed("c"), skill("d", { metadata: '{"name":""}' }), skill("e", { metadata: '{"name":5}' })]);
    expect(skills.map(({ id, openName }) => [id, openName])).toEqual([["a", undefined], ["b", "b"], ["n-c [c]", undefined], ["d", undefined], ["e", undefined]]);
  });
  test("tags that are null, or only contain the word, make no skill", () => {
    expect(ids([{ ...NOTE, tags: null }, { ...NOTE, id: "n2", tags: ["skills", "my skill"] }])).toEqual([[], ["note", "n2"]]);
  });
});

describe("a restore with skills", () => {
  const outcomes = ["stored", "updated", "removed", "unchanged", "newer_here", "removed_here", "differs_here"];
  const memories = [NOTE, ...outcomes.map((outcome) => skill(outcome))];

  test("merge: a line for each outcome before the first write, then the memories, then the skills", async () => {
    const written = ["stored", "updated", "removed"];
    const answers = Object.fromEntries(outcomes.map((outcome) => [outcome, [says(outcome), says(outcome), says("unchanged")]]));
    const result = await restore({ memories, answers });
    expect(result.errors).toEqual([]);
    expect(result.code).toBe(0);
    expect(result.lines).toEqual([
      "Skills to store (1): n-stored [stored]",
      "Skills to write as archived (1): n-updated [updated]",
      "Skills that this restore removes (1): n-removed [removed]",
      "Skills with nothing to write (1): n-unchanged [unchanged]",
      "Skills not written, since another version is current here (1): n-newer_here [newer_here]",
      "Skills not written, since their current version is closed or missing here; --replace brings it back (1): n-removed_here [removed_here]",
      "Skills not written, since a version is different here (1): n-differs_here [differs_here]",
    ]);
    expect(result.stdout.indexOf("Skills to store")).toBeLessThan(result.stdout.indexOf("Restoring Agent records"));
    // Each is checked, then written; what was written is checked again.
    expect(result.writes).toEqual([
      ...outcomes.map((outcome) => `check ${outcome}`), "PUT /Memory/note", ...outcomes.map((outcome) => `write ${outcome}`), ...written.map((outcome) => `check ${outcome}`),
    ]);
    expect(summary(result)).toBe("Skills restored 4/7");
    expect(result.stdout).toContain("  Memories: 1\n  Skills:   7 (versions: 7)\n");
    expect(result.stdout).toContain("Restoring Memory records...\nRestoring skills...\n");
    expect(result.sent.every(({ replace }) => replace === false)).toBe(true);
  }, CASE_BUDGET_MS);

  test("--replace deletes and writes a note itself, and sends the versions of a skill in one request", async () => {
    const result = await restore({ memories: [closed("v1", { skillSubjectId: "v1" }), NOTE, skill("v2", { skillSubjectId: "v1", supersedes: "v1" })], flags: ["--replace"] });
    expect(result.errors).toEqual([]);
    expect(result.code).toBe(0);
    expect(result.writes).toEqual(["check v1", "DELETE /Memory/note", "PUT /Memory/note", "write v1", "check v1"]);
    expect(result.sent.map(({ replace, check, versions }) => [replace, check, versions.length])).toEqual([[true, true, 2], [true, false, 2], [true, true, 2]]);
  }, CASE_BUDGET_MS);

  test("a dry run checks only, and prints what the server says about the versions", async () => {
    for (const flags of [["--dry-run"], ["--replace", "--dry-run"]]) {
      const result = await restore({ memories: [NOTE, skill("a"), skill("b")], flags, answers: { a: [says("stored", { flagged: ["a1"], redacted: ["a2", "a3"] })] } });
      expect(result.code, result.errors.join("\n")).toBe(0);
      expect(result.writes).toEqual(["check a", "check b"]);
      expect(result.lines).toEqual(["Skills to store (2): n-a [a], n-b [b]", "Closed skill versions that fail a content check, stored as private (1): a1", "Skill versions that the server redacts (2): a2, a3"]);
      expect(result.stdout).toContain("Dry run complete");
    }
  }, CASE_BUDGET_MS);

  test("a write-back mark and empty promotion fields are not sent", async () => {
    const result = await restore({ memories: [skill("a", { writeBackWriteId: "w", promotionStatus: null, promotedAt: null, promotedBy: null, promotionContentHash: null }), skill("b", { promotionStatus: "approved" })] });
    expect(result.sent.flatMap(({ versions }) => versions).map((row) => [row.id, "writeBackWriteId" in row, "promotedAt" in row, row.promotionStatus])).toEqual(
      [["a", false, false, undefined], ["b", false, false, "approved"], ["a", false, false, undefined], ["b", false, false, "approved"], ["a", false, false, undefined], ["b", false, false, "approved"]]);
  }, CASE_BUDGET_MS);

  test("the names come from the archive and are escaped", async () => {
    const result = await restore({ memories: [skill("x", { metadata: JSON.stringify({ name: "a\u001b[2Kb" }) })] });
    expect(result.lines).toEqual(["Skills to store (1): a\\u{1b}[2Kb [x]"]);
  }, CASE_BUDGET_MS);

  test("an archive without a skill: merge sends no /RestoreSkill request and prints nothing about skills", async () => {
    const result = await restore({ memories: [NOTE] });
    expect(result.code).toBe(0);
    expect(result.sent).toEqual([]);
    expect(result.stdout).not.toMatch(/Skill|Restoring skills/);
  }, CASE_BUDGET_MS);
});

describe("the shipped skill", () => {
  const shipped = (fields: Row = {}) => skill(SHIPPED, { agentId: "admin", ...fields });
  const own = (fields: Row = {}) => shipped({ id: "mine", skillSubjectId: SHIPPED, supersedes: SHIPPED, ...fields });
  for (const [what, memories, here, outcome] of [
    ["open", [shipped()], [shipped()], "updated"],
    ["open, with a closed version of the operator's own", [shipped(), own({ validTo: AT })], [], "stored"],
    ["open, and here an own version is current", [shipped()], [shipped({ validTo: AT }), own()], "newer_here"],
  ] as [string, Row[], Row[], string][]) {
    test(`${what}: only /RestoreSkill gets it, with all its versions`, async () => {
      for (const flags of [[], ["--replace"]]) {
        const planned = outcome === "newer_here" && flags.length > 0 ? says("updated", { written: [SHIPPED], closed: ["mine"] }) : says(outcome);
        const result = await restore({ memories: [NOTE, ...memories], here, flags, answers: { [SHIPPED]: [planned, planned, says("unchanged")] } });
        expect(result.errors).toEqual([]);
        expect(result.code).toBe(0);
        expect(result.writes.filter((write) => write.includes(SHIPPED)).slice(0, 2)).toEqual([`check ${SHIPPED}`, `write ${SHIPPED}`]);
        expect(result.writes.filter((write) => write.includes("/Memory/"))).toEqual(flags.length > 0 ? ["DELETE /Memory/note", "PUT /Memory/note"] : ["PUT /Memory/note"]);
        expect(result.sent.every(({ versions }) => versions.length === memories.length)).toBe(true);
        expect(result.stdout).not.toContain("not in the archive");
      }
    }, CASE_BUDGET_MS);
  }

  const failed = (reason: string, status = 409) => `Error: Skill n-${SHIPPED} [${SHIPPED}] (agent admin): POST failed (HTTP ${status}): ${reason}`;
  // Another skill of the same agent has the same name, and does not wait for the one that is left out.
  const memories = [NOTE, shipped(), own({ validTo: AT }), skill("good", { agentId: "admin", metadata: shipped().metadata })];
  const agents = [FLINT, { ...FLINT, id: "admin" }];
  for (const [error, id] of [["skill_id_reserved", SHIPPED], ["skill_id_taken", SHIPPED], ["skill_id_taken", "mine"]] as const) {
    test(`${error} (${id}): it is named before the first write and left out, and the rest is restored`, async () => {
      const answers = { [SHIPPED]: [refuses(409, error, { id })] };
      const leftOut = `${failed(`${error} (${id})`)}; this skill is left out, and what is here under its id stays as it is`;
      for (const flags of [[], ["--replace"]]) {
        const base = { memories, agents, live: agents, here: [shipped(), own()], answers };
        const result = await restore({ ...base, flags });
        expect(result.errors).toEqual([leftOut]);
        expect(result.lines).toEqual([`Skills to store (1): n-${SHIPPED} [good]`]);
        expect(result.order).toEqual([`check ${SHIPPED}`, leftOut, "check good", ...(flags.length > 0 ? ["DELETE /Memory/note"] : []), "PUT /Memory/note", "write good", "check good"]);
        expect(result.stdout).not.toContain("omplete");
        expect(result.code).toBe(1);
        stopped(await restore({ ...base, flags: [...flags, "--dry-run"] }), leftOut);
      }
      // Another refusal still stops --replace, and comes after this line.
      stopped(await restore({ memories, agents, live: agents, answers: { ...answers, good: [refuses(409, error, { id: "good" })] }, flags: ["--replace"] }),
        leftOut, `Error: Skill n-${SHIPPED} [good] (agent admin): POST failed (HTTP 409): ${error} (good)`, NOTHING_DELETED);
    }, CASE_BUDGET_MS);
  }

  test("any other refusal of it is one like that of another skill", async () => {
    for (const [status, reason] of [[409, "another_conflict"], [403, "skill_id_reserved"], [500, "skill_id_reserved"], [403, "skill_id_taken"], [500, "skill_id_taken"]] as const) {
      const [answers, error] = [{ [SHIPPED]: [refuses(status, reason)] }, failed(reason, status)];
      const merged = await restore({ memories: [NOTE, shipped()], answers });
      expect(merged.errors).toEqual([error]);
      expect(merged.lines).toEqual([`Skills not written, for the reasons at the end (1): n-${SHIPPED} [${SHIPPED}]`]);
      expect([merged.writes, merged.code]).toEqual([[`check ${SHIPPED}`, "PUT /Memory/note"], 1]);
      stopped(await restore({ memories: [NOTE, shipped()], answers, flags: ["--replace"] }), error, NOTHING_DELETED);
    }
  }, CASE_BUDGET_MS);
});

describe("the write decides, not the check", () => {
  test("another outcome is printed; one that this instance wins is no failure", async () => {
    const answers = { a: [says("stored"), says("newer_here")], b: [says("updated"), says("removed"), says("unchanged")], c: [says("unchanged"), says("updated"), says("unchanged")] };
    const result = await restore({ memories: [skill("a"), skill("b"), skill("c")], answers });
    expect(result.errors).toEqual([]);
    expect(result.code).toBe(0);
    expect(result.lines.slice(3)).toEqual([
      "Changed since the plan: Skills not written, since another version is current here (1): n-a [a]",
      "Changed since the plan: Skills that this restore removes (1): n-b [b]",
      "Changed since the plan: Skills to write as archived (1): n-c [c]",
    ]);
    expect(result.writes).toEqual(["check a", "check b", "check c", "write a", "write b", "write c", "check b", "check c"]);
    expect(summary(result)).toBe("Skills restored 2/3");
  }, CASE_BUDGET_MS);

  test("the versions that the write flags or redacts are printed, not the ones of the check", async () => {
    const result = await restore({ memories: [skill("a")], answers: { a: [says("stored", { flagged: ["old"] }), says("stored", { flagged: ["v1"], redacted: ["v2"] }), says("unchanged")] } });
    expect(result.lines.slice(1)).toEqual(["Closed skill versions that fail a content check, stored as private (1): v1", "Skill versions that the server redacts (1): v2"]);
    expect(result.code).toBe(0);
  }, CASE_BUDGET_MS);

  test("a written skill that the second check does not find as archived is a failure", async () => {
    for (const [answer, reason] of [
      [says("updated"), "verification failed (updated)"], [refuses(500), "POST failed (HTTP 500)"], [{ none: true }, "POST failed (HTTP unavailable)"],
      [{ ...says("unchanged"), status: 500 }, "POST failed (HTTP 500)"], [says("unchanged", { subjectId: "b" }), "POST failed (HTTP 200)"],
      [says("un\u001b[2Jknown"), "POST failed (HTTP 200)"],
    ] as [Answer, string][]) {
      const result = await restore({ memories: [skill("a")], answers: { a: [says("stored"), says("stored"), answer] } });
      expect(result.errors).toEqual([`Error: Skill n-a [a] (agent flint): ${reason}; run the restore again`]);
      expect(result.code).toBe(1);
      expect(result.stdout).not.toContain("Restore complete");
    }
  }, CASE_BUDGET_MS);
});

describe("a server that does not know the path", () => {
  for (const flags of [[], ["--dry-run"], ["--replace"], ["--replace", "--dry-run"]]) {
    test(`nothing is written${flags.map((flag) => ` ${flag}`).join("")}`, async () => {
      const result = await restore({ memories: [NOTE, skill("a"), skill("b")], flags, answers: { a: [refuses(404)] } });
      stopped(result, `Error: the server cannot restore skills (it does not know RestoreSkill); upgrade it, then run the restore again; ${(flags.includes("--replace") ? NOTHING_DELETED : NOTHING_WRITTEN).slice("Error: ".length)}`);
      expect(result.writes).toEqual(["check a"]);
    }, CASE_BUDGET_MS);
  }
});

describe("a skill of an agent that is not here", () => {
  test("is planned, and written after the agent", async () => {
    for (const flags of [[], ["--replace"]]) {
      const result = await restore({ memories: [skill("a")], live: [], flags });
      expect(result.errors).toEqual([]);
      expect(result.code).toBe(0);
      expect(result.lines).toEqual(["Agents to create (1): flint", "Skills to store (1): n-a [a]"]);
      expect(result.writes).toEqual(["check a", "POST /AgentAdminMutation", "write a", "check a"]);
    }
  }, CASE_BUDGET_MS);

  test("is refused if this restore does not create the agent either", async () => {
    const lost = skill("a", { agentId: "nobody" });
    const reason = "Error: Skill n-a [a] (agent nobody): POST failed (HTTP 404): agent_not_found (nobody)";
    const merged = await restore({ memories: [lost, NOTE] });
    expect(merged.errors).toEqual([reason]);
    expect(merged.writes).toEqual(["check a", "PUT /Memory/note"]);
    expect(merged.code).toBe(1);
    stopped(await restore({ memories: [lost, NOTE], flags: ["--replace"] }), reason, NOTHING_DELETED);
  }, CASE_BUDGET_MS);

  test("is planned only by the 404 that says so", async () => {
    const plan = says("stored")!.body!;
    for (const [answer, reason] of [
      [refuses(500, "agent_not_found", { id: "flint", plan }), "HTTP 500): agent_not_found (flint)"], [refuses(404, "else", { id: "flint", plan }), "HTTP 404): else (flint)"],
      [refuses(404, "agent_not_found", { id: "flint", plan: { ...plan, subjectId: "b" } }), "HTTP 404): agent_not_found (flint)"],
      [refuses(404, "agent_not_found", { id: "flint", plan: { ...plan, outcome: "waits" } }), "HTTP 404): agent_not_found (flint)"],
      [refuses(404, "agent_not_found", { id: "other", plan }), "HTTP 404): agent_not_found (other)"], [refuses(404, "agent_not_found", { plan }), "HTTP 404): agent_not_found"],
    ] as [Answer, string][]) {
      stopped(await restore({ memories: [skill("a")], live: [], flags: ["--replace"], answers: { a: [answer] } }), `Error: Skill n-a [a] (agent flint): POST failed (${reason}`, NOTHING_DELETED);
    }
    // The agent was there or created before the write: then the same answer is a failure.
    const gone = refuses(404, "agent_not_found", { id: "flint", plan });
    const result = await restore({ memories: [skill("a")], live: [], answers: { a: [gone, { ...gone, body: { ...gone!.body, plan: { ...plan, outcome: "unchanged" } } }, { ...gone, body: { ...gone!.body, plan: { ...plan, outcome: "unchanged" } } }] } });
    expect(result.errors).toEqual(["Error: Skill n-a [a] (agent flint): POST failed (HTTP 404): agent_not_found (flint); run the restore again"]);
  }, CASE_BUDGET_MS);

  test("is not written in merge mode when the agent was refused, nor read or named afterwards", async () => {
    const answers = { v1: [refuses(404, "agent_not_found", { id: "flint", plan: says("unchanged", { flagged: ["v1"] })!.body })] };
    const result = await restore({ memories: [closed("v1"), skill("v2", { skillSubjectId: "v1", supersedes: "v1", embedding: null }), NOTE], live: [], here: [skill("v2", { embedding: null })], refuseAgents: true, answers });
    expect(result.writes).toEqual(["check v1", "POST /AgentAdminMutation"]);
    expect(result.lines).toEqual(["Agents to create (1): flint", "Skills with nothing to write (1): n-v2 [v1]"]);
    expect(result.errors).toEqual(["Error: Agent flint (agent flint): POST failed (HTTP 400): invalid_agent; its Souls (0) and Memories (3) were not written"]);
    expect(result.code).toBe(1);
  }, CASE_BUDGET_MS);
});

test("each request for a skill says whether the archive has an agent for its owner, whatever is here", async () => {
  const admin: Row = { ...FLINT, id: "admin" };
  const memories = [skill("a"), skill("b", { agentId: "admin" })];
  for (const [agents, live, owned] of [[[FLINT], [FLINT], true], [[FLINT], [admin], true], [[FLINT, admin], [], false]] as [Row[], Row[], boolean][]) {
    const answers = { a: [null, refuses(409, "skill_head_moved")], b: [refuses(413), null, refuses(409, "skill_head_moved")] };
    const result = await restore({ memories, agents, live, answers });
    expect(result.errors).toEqual([]);
    expect(result.sent.map(({ versions, check, operatorOwned }) => [versions[0].id, check, operatorOwned])).toEqual([
      ["a", true, false], ["b", true, owned], ["b", true, owned], ["a", false, false], ["a", false, false], ["b", false, owned], ["b", false, owned], ["a", true, false], ["b", true, owned],
    ]);
  }
}, CASE_BUDGET_MS);

test("--replace: the skills of an agent that could not be created are refused; those of one that is here are written, also when its update failed", async () => {
  const kern: Row = { ...FLINT, id: "kern" };
  const memories = [skill("a"), skill("b"), NOTE, skill("c", { agentId: "kern" })];
  const result = await restore({ memories, agents: [FLINT, kern], live: [{ ...kern, name: "old" }], flags: ["--replace"], refuseAgents: true });
  expect(result.writes).toEqual(["check a", "check b", "check c", "DELETE /Memory/note", "POST /AgentAdminMutation", "PUT /Agent/kern", "PUT /Memory/note", "write a", "write b", "write c", "check a", "check b", "check c"]);
  expect(result.errors).toEqual([
    "Error: Agent flint (agent flint): POST failed (HTTP 400): invalid_agent",
    "Error: Agent kern (agent kern): PUT failed (HTTP 400): invalid_agent",
    "Error: Skill n-a [a] (agent flint): POST failed (HTTP 404): agent_not_found (flint); run the restore again",
    "Error: Skill n-b [b] (agent flint): POST failed (HTTP 404): agent_not_found (flint); run the restore again",
  ]);
  expect(result.code).toBe(1);
}, CASE_BUDGET_MS);

describe("a skill that the server refuses", () => {
  const memories = [NOTE, skill("bad"), skill("good")];
  for (const [answer, reason] of [
    [refuses(400, "invalid_archived_skill", { field: "supersedes", id: "v2" }), "POST failed (HTTP 400): invalid_archived_skill (supersedes, v2)"],
    [refuses(403, "forbidden: x\u001b[2J", { id: "v1" }), "POST failed (HTTP 403): forbidden: x\\u{1b}[2J (v1)"],
    [refuses(409, "skill_id_taken", { id: "v1" }), "POST failed (HTTP 409): skill_id_taken (v1)"],
    [says("another"), "POST failed (HTTP 200)"],
    [says("waits"), "POST failed (HTTP 200)"],
    [{ body: { outcome: ["waits"] } }, "POST failed (HTTP 200)"],
    [says("stored", { subjectId: "good" }), "POST failed (HTTP 200)"],
    [{ ...says("stored"), status: 500 }, "POST failed (HTTP 500)"],
    [refuses(500), "POST failed (HTTP 500)"],
    [refuses(302), "POST was answered with HTTP 302 redirect, which restore does not follow; no request was sent to the redirected location"],
    [{ none: true }, "POST failed (HTTP unavailable)"],
  ] as [Answer, string][]) {
    test(JSON.stringify(answer), async () => {
      const error = `Error: Skill n-bad [bad] (agent flint): ${reason}`;
      const merged = await restore({ memories, answers: { bad: [answer] } });
      expect(merged.errors).toEqual([error]);
      expect(merged.lines).toEqual(["Skills to store (1): n-good [good]", "Skills not written, for the reasons at the end (1): n-bad [bad]"]);
      expect(merged.writes).toEqual(["check bad", "check good", "PUT /Memory/note", "write good", "check good"]);
      expect(merged.code).toBe(1);
      stopped(await restore({ memories, answers: { bad: [answer] }, flags: ["--dry-run"] }), error);
      stopped(await restore({ memories, answers: { bad: [answer] }, flags: ["--replace"] }), error, NOTHING_DELETED);
      stopped(await restore({ memories, answers: { bad: [answer] }, flags: ["--replace", "--dry-run"] }), error, NOTHING_DELETED);
    }, CASE_BUDGET_MS);
  }

  test("a write that is refused after the check is a failure, and the others are written", async () => {
    const result = await restore({ memories, answers: { bad: [says("stored", { flagged: ["v1"] }), refuses(409, "skill_id_taken", { id: "v1" }), refuses(409, "skill_id_taken", { id: "v1" })] } });
    expect(result.errors).toEqual(["Error: Skill n-bad [bad] (agent flint): POST failed (HTTP 409): skill_id_taken (v1); run the restore again"]);
    expect(result.lines).toEqual(["Skills to store (2): n-bad [bad], n-good [good]"]);
    expect(result.writes).toEqual(["check bad", "check good", "PUT /Memory/note", "write bad", "write good", "check bad", "check good"]);
    expect(result.code).toBe(1);
  }, CASE_BUDGET_MS);
});

describe("two skills with one name", () => {
  const taken = (...ids: string[]) => says("same_name_here", { sameName: ids });

  test("one here that this restore does not change: merge names both, --replace stops", async () => {
    const answers = { a: [taken("x"), taken("x")], b: [says("unchanged"), says("unchanged")] };
    const merged = await restore({ memories: [skill("a"), skill("b")], answers });
    expect(merged.errors).toEqual([]);
    expect(merged.code).toBe(0);
    expect(merged.lines).toEqual(["Skills with nothing to write (1): n-b [b]", "Skills not written, since the agent has another open skill of the same name here (1): n-a [a] (here: x)"]);
    expect(summary(merged)).toBe("Skills restored 1/2");
    for (const flags of [["--replace"], ["--replace", "--dry-run"]]) {
      stopped(await restore({ memories: [skill("a"), skill("b")], answers, flags }),
        "Error: Skill n-a [a] (agent flint): the agent has another open skill of the same name here, which does not give the name up first: x; remove or rename that one, then re-run", NOTHING_DELETED);
    }
  }, CASE_BUDGET_MS);

  test("one here that this restore closes or writes: the other one is written after it", async () => {
    for (const flags of [[], ["--replace"]]) {
      for (const change of [says("removed", { closed: ["b2"] }), says("updated", { written: ["b2"] })]) {
        const answers = { a: [taken("b2"), says("stored"), says("unchanged")], b: [change, change, says("unchanged")] };
        const result = await restore({ memories: [skill("a"), closed("b")], answers, flags });
        expect(result.errors).toEqual([]);
        expect(result.code).toBe(0);
        expect(result.lines).toHaveLength(2);
        expect(result.lines).toContain("Skills to write once another archived skill has given up their name here (1): n-a [a]");
        expect(result.writes).toEqual(["check a", "check b", "write b", "write a", "check b", "check a"]);
      }
    }
  }, CASE_BUDGET_MS);

  test("two that have traded their names here: merge names both, --replace stops", async () => {
    const answers = { a: [taken("b"), taken("b")], b: [taken("a"), taken("a")] };
    const merged = await restore({ memories: [skill("a"), skill("b")], answers });
    expect([merged.code, merged.errors]).toEqual([0, []]);
    expect(merged.lines).toEqual(["Skills not written, since the agent has another open skill of the same name here (2): n-a [a] (here: b), n-b [b] (here: a)"]);
    const reason = (one: string, other: string) => `Error: Skill n-${one} [${one}] (agent flint): the agent has another open skill of the same name here, which does not give the name up first: ${other}; remove or rename that one, then re-run`;
    stopped(await restore({ memories: [skill("a"), skill("b")], answers, flags: ["--replace"] }), reason("a", "b"), reason("b", "a"), NOTHING_DELETED);
  }, CASE_BUDGET_MS);

  test("a write that waited and got no clear answer: the skill has nothing to write when the check finds it", async () => {
    const answers = { a: [taken("b2"), { none: true }, says("unchanged")], b: [says("removed", { closed: ["b2"] }), says("removed"), says("unchanged")] };
    const result = await restore({ memories: [skill("a"), closed("b")], answers });
    expect(result.code, result.errors.join("\n")).toBe(0);
    expect(summary(result)).toBe("Skills restored 2/2");
  }, CASE_BUDGET_MS);

  test("--replace fails when the name is taken after all; merge does not", async () => {
    const answers = { a: [taken("b2"), taken("b2"), taken("b2")], b: [says("removed", { closed: ["b2"] })] };
    const replaced = await restore({ memories: [skill("a"), closed("b")], answers, flags: ["--replace"] });
    expect(replaced.errors).toEqual(["Error: Skill n-a [a] (agent flint): verification failed (same_name_here); run the restore again"]);
    expect(replaced.code).toBe(1);
    const merged = await restore({ memories: [skill("a"), closed("b")], answers });
    expect(merged.code).toBe(0);
    expect(merged.lines.at(-1)).toBe("Changed since the plan: Skills not written, since the agent has another open skill of the same name here (1): n-a [a]");
  }, CASE_BUDGET_MS);

  const named = (id: string, name: string, fields: Row = {}) => skill(id, { metadata: JSON.stringify({ name }), ...fields });
  const twin = (one: string, other: string) => `Error: Skill same [${one}] (agent flint): the archive has another open skill of the agent with the same name: same [${other}]; ${CORRECTED}`;

  test("both open in the archive: neither is written, both are named, and merge restores the rest", async () => {
    const memories = [named("a", "same"), NOTE, named("b", "same"), named("c", "other"), named("d", "same", { validTo: AT })];
    const merged = await restore({ memories });
    expect(merged.errors).toEqual([twin("a", "b"), twin("b", "a")]);
    expect(merged.lines).toEqual(["Skills to store (2): other [c], same [d]", "Skills not written, for the reasons at the end (2): same [a], same [b]"]);
    expect(merged.writes.filter((write) => !write.startsWith("check "))).toEqual(["PUT /Memory/note", "write c", "write d"]);
    expect(merged.code).toBe(1);
    stopped(await restore({ memories, flags: ["--replace"] }), twin("a", "b"), twin("b", "a"), NOTHING_DELETED);
    // One of them is here: the other one is not written beside it.
    expect((await restore({ memories, answers: { a: [says("unchanged")], b: [taken("a")] } })).errors).toEqual([twin("a", "b"), twin("b", "a")]);
  }, CASE_BUDGET_MS);

  test("of two agents, or when nothing would be written for either: no failure", async () => {
    const other: Row = { ...FLINT, id: "kern" };
    expect((await restore({ memories: [named("a", "same"), named("b", "same", { agentId: "kern" })], agents: [FLINT, other], live: [FLINT, other] })).errors).toEqual([]);
    expect((await restore({ memories: [skill("a", { metadata: null }), skill("b", { metadata: null })] })).errors).toEqual([]);
    for (const flags of [[], ["--replace"]]) {
      const here = [says("unchanged"), says("unchanged")];
      const result = await restore({ memories: [named("a", "same"), named("b", "same")], answers: { a: here, b: [...here] }, flags });
      expect(result.errors).toEqual([]);
      expect(result.code).toBe(0);
    }
    expect((await restore({ memories: [named("a", "same"), named("b", "same")], answers: { a: [says("removed_here"), says("removed_here")], b: [says("unchanged"), says("unchanged")] } })).code).toBe(0);
  }, CASE_BUDGET_MS);
});

describe("another write is in the way", () => {
  for (const [status, error] of [[503, "memory_busy"], [409, "instruction_version_busy"], [409, "skill_head_moved"]] as const) {
    test(`${error}: the write is sent again, at most three times`, async () => {
      const busy = refuses(status, error);
      const started = performance.now();
      const result = await restore({ memories: [skill("a")], answers: { a: [says("stored"), busy, busy, busy] } });
      expect(result.errors).toEqual([]);
      expect(result.code).toBe(0);
      expect(result.writes).toEqual(["check a", "write a", "write a", "write a", "write a", "check a"]);
      // It waits before each of them: 0.25, 0.5 and 0.75 seconds.
      expect(performance.now() - started).toBeGreaterThan(1_500);
      const failed = await restore({ memories: [skill("a")], answers: { a: [says("stored"), busy, busy, busy, busy, says("stored")] } });
      expect(failed.errors).toEqual([`Error: Skill n-a [a] (agent flint): POST failed (HTTP ${status}): ${error}; run the restore again`]);
      expect(failed.writes).toEqual(["check a", "write a", "write a", "write a", "write a", "check a"]);
      expect(failed.code).toBe(1);
    }, CASE_BUDGET_MS);
  }

  test("a failed write of a skill that was as archived is a failure when it no longer is, and else counts once", async () => {
    const result = await restore({ memories: [skill("a")], answers: { a: [says("unchanged"), refuses(500, "x"), says("updated")] } });
    expect(result.errors).toEqual(["Error: Skill n-a [a] (agent flint): POST failed (HTTP 500): x; run the restore again"]);
    expect(result.code).toBe(1);
    expect(summary(await restore({ memories: [skill("a")], answers: { a: [says("unchanged"), refuses(500, "x"), says("unchanged")] } }))).toBe("Skills restored 1/1");
  }, CASE_BUDGET_MS);

  test("a write whose outcome is not known is not sent again: what is stored decides", async () => {
    for (const [answer, reason] of [
      [refuses(503, "write_outcome_unknown"), "POST failed (HTTP 503): write_outcome_unknown; run the restore again; if it says the same, restart the server first"],
      [{ none: true }, "POST failed (HTTP unavailable); run the restore again"],
      [refuses(409, "stored_row_changed"), "POST failed (HTTP 409): stored_row_changed; run the restore again"],
      [refuses(200), "POST failed (HTTP 200); run the restore again"],
      [{ body: { outcome: "else" } }, "POST failed (HTTP 200); run the restore again"],
      [{ body: { outcome: ["stored"] } }, "POST failed (HTTP 200); run the restore again"],
      [{ status: 500, body: { outcome: "stored" } }, "POST failed (HTTP 500); run the restore again"],
      [says("stored", { subjectId: "b" }), "POST failed (HTTP 200); run the restore again"],
    ] as [Answer, string][]) {
      const stored = await restore({ memories: [skill("a")], answers: { a: [says("stored", { redacted: ["a"], flagged: ["a"] }), answer, says("unchanged")] } });
      // The plan's lists are not repeated: that write may not have happened.
      expect(stored.lines).toEqual(["Skills to store (1): n-a [a]"]);
      expect(stored.errors).toEqual([]);
      expect(stored.code).toBe(0);
      expect(summary(stored)).toBe("Skills restored 1/1");
      expect(stored.writes).toEqual(["check a", "write a", "check a"]);
      const lost = await restore({ memories: [skill("a")], answers: { a: [says("stored"), answer, says("stored")] } });
      expect(lost.errors).toEqual([`Error: Skill n-a [a] (agent flint): ${reason}`]);
      expect(lost.writes).toEqual(["check a", "write a", "check a"]);
      expect(lost.code).toBe(1);
    }
  }, CASE_BUDGET_MS);
});

describe("a skill that is too large for one request", () => {
  const vector = { embedding: [0.1, 0.2] };
  const memories = [closed("v1", vector), skill("v2", { skillSubjectId: "v1", supersedes: "v1", ...vector }), NOTE];
  const LINE = "Skills sent without the vectors of their closed versions, since the request would be too large (1): n-v2 [v1]";

  test("its closed versions are sent without their vectors, and it is named", async () => {
    const result = await restore({ memories, answers: { v1: [refuses(413)] } });
    expect(result.errors).toEqual([]);
    expect(result.code).toBe(0);
    expect(result.lines).toEqual(["Skills to store (1): n-v2 [v1]", LINE]);
    expect(result.sent.map(({ check, versions }) => [check, ...versions.map((row: Row) => [row.embedding, row.embeddingModel])])).toEqual([
      [true, [[0.1, 0.2], "m"], [[0.1, 0.2], "m"]], [true, [null, null], [[0.1, 0.2], "m"]], [false, [null, null], [[0.1, 0.2], "m"]], [true, [null, null], [[0.1, 0.2], "m"]],
    ]);
  }, CASE_BUDGET_MS);

  test("too large only at the write: it is named too", async () => {
    const result = await restore({ memories, answers: { v1: [says("stored"), refuses(413)] } });
    expect([result.code, result.errors]).toEqual([0, []]);
    expect(result.lines).toEqual(["Skills to store (1): n-v2 [v1]", LINE]);
  }, CASE_BUDGET_MS);

  test("still too large: it is refused, and --replace stops before the first delete", async () => {
    const answers = { v1: [refuses(413), refuses(413)] };
    const reason = "Error: Skill n-v2 [v1] (agent flint): POST failed (HTTP 413): too large for one request, also without the vectors of its closed versions";
    const merged = await restore({ memories, answers });
    expect(merged.errors).toEqual([reason]);
    expect(merged.writes).toEqual(["check v1", "check v1", "PUT /Memory/note"]);
    stopped(await restore({ memories, answers, flags: ["--replace"] }), reason, NOTHING_DELETED);
  }, CASE_BUDGET_MS);
});

test("a skill that is as archived, and whose version here is open and has a text and no vector, is named", async () => {
  const bare = { embedding: null, embeddingModel: null };
  const memories = [
    skill("a", bare), skill("b", { ...bare, trigger: "computed" }), closed("c", bare), skill("d", { ...bare, embedding: [] }), skill("e", { ...bare, content: "" }), skill("f", bare), skill("g"), skill("h", { trigger: "lost" }), skill("i"),
    skill("j", { ...bare, trigger: "unread" }), skill("k", bare), skill("l", { ...bare, trigger: "no text" }),
    skill("m", bare), skill("n", bare), skill("o", bare), closed("p", { ...bare, skillSubjectId: "p" }), skill("p2", { ...bare, skillSubjectId: "p", supersedes: "p" }),
    skill("q", bare), skill("r", bare),
  ];
  // f is left as it is here; i is missing, and j and l cannot be read; k had nothing to write.
  const answers = { f: [says("newer_here"), says("newer_here")], i: [says("stored"), says("stored"), says("unchanged")], k: [says("unchanged"), says("unchanged")] };
  // After the last check another write has closed m, emptied n, made an ordinary memory of o and another skill of r. The answer for q is another row.
  const reread = { m: { validTo: AT }, n: { content: "" }, o: { tags: ["note"] }, q: { id: "else", skillSubjectId: "q" }, r: { skillSubjectId: "else" } };
  const result = await restore({ memories, here: [skill("f", bare), skill("k", bare)], answers, reread });
  expect(result.errors).toEqual([]);
  expect(result.code).toBe(0);
  expect(result.lines.slice(3)).toEqual(["Skills without a search vector; flair reembed can compute it (5): n-k [k], n-a [a], n-d [d], n-h [h], n-p2 [p]"]);
  // Not when the last check finds something else: another write can have closed it.
  for (const write of [says("stored"), refuses(500)]) {
    const failed = await restore({ memories: [skill("a", bare)], here: [closed("a", bare)], answers: { a: [says("stored"), write, says("removed_here")] } });
    expect([failed.code, failed.lines]).toEqual([1, ["Skills to store (1): n-a [a]"]]);
  }
}, CASE_BUDGET_MS);

describe("restore looks at the skills that are here", () => {
  for (const [what, note, row, why] of [
    ["whose id is an open skill here", NOTE, skill("note"), "this id is a skill here"],
    ["whose id is a closed version here", NOTE, closed("note"), "this id is a skill here"],
    ["that supersedes a skill here", { ...NOTE, supersedes: "old" }, skill("old"), "it supersedes a skill here"],
    ["that supersedes a skill here in another spelling", { ...NOTE, supersedes: "s%61me" }, skill("same"), "it supersedes a skill here"],
    ["that supersedes a skill here with that spelling as its id", { ...NOTE, supersedes: "s%61me" }, skill("s%61me"), "it supersedes a skill here"],
    ["under the id of the shipped skill", { ...NOTE, id: SHIPPED, tags: undefined }, skill(SHIPPED), "this id is a skill here"],
    ["that supersedes the shipped skill", { ...NOTE, supersedes: SHIPPED }, skill(SHIPPED), "it supersedes a skill here"],
    ["that supersedes the shipped skill in another spelling", { ...NOTE, supersedes: "skill%3Ausing-flair" }, skill(SHIPPED), "it supersedes a skill here"],
  ] as [string, Row, Row, string][]) {
    test(`an archived memory ${what} is not written; --replace stops`, async () => {
      const reason = `Error: Memory ${note.id} (agent flint): not written, since ${why}; ${CORRECTED}`;
      // note2 supersedes nothing, also not the skill with this id.
      const given = { memories: [note, { ...NOTE, id: "note2" }, skill("a")], here: [row, skill("undefined")] };
      stopped(await restore({ ...given, flags: ["--replace"] }), reason, NOTHING_DELETED);
      const planned = await restore({ ...given, flags: ["--dry-run"] });
      expect([planned.code, planned.errors, planned.writes]).toEqual([1, [reason], ["check a"]]);
      const merged = await restore(given);
      expect([merged.code, merged.errors, merged.writes]).toEqual([1, [reason], ["check a", "PUT /Memory/note2", "write a", "check a"]]);
      expect(merged.lines).toEqual(["Skills to store (1): n-a [a]"]);
    }, CASE_BUDGET_MS);
  }

  test("open skills that are not in the archive are named and left; closed ones and versions of archived skills are not named", async () => {
    const here = [skill(SHIPPED), closed("old"), skill("a"), skill("a3"), skill("a2", { skillSubjectId: "a" }), skill("mine"), skill("yours", { skillSubjectId: "y" }), skill("old2", { supersedes: "a" })];
    const result = await restore({ memories: [closed("a"), skill("a3", { skillSubjectId: "a", supersedes: "a" })], here, flags: ["--replace"] });
    expect(result.errors).toEqual([]);
    expect(result.lines).toEqual(["Skills to store (1): n-a3 [a]", `Open skills here that are not in the archive, left as they are (4): ${SHIPPED}, mine, yours, old2`]);
    expect(result.writes.filter((write) => write.startsWith("DELETE "))).toEqual([]);
  }, CASE_BUDGET_MS);

  test("a listing that cannot be read stops it", async () => {
    for (const [here, status] of [[refuses(500, "x"), 500], [{ status: 500, body: [] }, 500], [{ body: { rows: [] } }, 200], [{ body: [skill("b"), null] }, 200], [{ body: [skill("b"), {}] }, 200], [{ none: true }, "unavailable"]] as [Answer, unknown][]) {
      const reason = `Error: the skills here could not be listed (HTTP ${status})`;
      stopped(await restore({ memories: [NOTE], here, flags: ["--replace"] }), reason, NOTHING_DELETED);
      stopped(await restore({ memories: [NOTE], here }), reason, NOTHING_WRITTEN);
      expect((await restore({ memories: [skill("a")], here })).code).toBe(0);
    }
  }, CASE_BUDGET_MS);

  test("a Soul with the text of an archived skill that is here is refused before the first delete", async () => {
    const soul: Row = { id: "flint:how", agentId: "flint", key: "how", value: "how to a", createdAt: AT };
    const result = await restore({ memories: [skill("a"), NOTE], souls: [soul], here: [{ ...skill("a") }], flags: ["--replace"] });
    stopped(result, "Error: Soul flint:how: its value equals the content of the same agent's Memory a, which the Soul learned-content rule refuses (soul_value_is_learned_content); remove or edit that Memory row or the archived Soul's value, then re-run; no rows were deleted");
    // The text of a memory that is deleted before the Soul is written does not count.
    expect((await restore({ memories: [NOTE], souls: [{ ...soul, value: NOTE.content }], here: [NOTE], flags: ["--replace"] })).code).toBe(0);
  }, CASE_BUDGET_MS);
});
