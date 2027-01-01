/**
 * restore-agents-2703.test.ts — flair#2703: what `flair restore` sends for the
 * archived agents, and what it says, for answers that a real Harper gives only
 * by chance or not at all: an older server, a refused or unclear prepare, a
 * refused create. The behaviour itself runs against a real Harper in
 * test/integration/restore-creates-agents-2703.test.ts.
 *
 * The command runs in a child process; `fetch` is a small Flair in memory.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../helpers/temp-dir.ts";
import { verifyAgentPrepareBody } from "../../src/lib/agent-admin-mutation.ts";
import { comparePreservedFields } from "../../src/lib/restore-verify.ts";

const commandPath = join(import.meta.dirname, "../../src/commands/restore.ts");
const commanderPath = join(import.meta.dirname, "../../node_modules/commander/index.js");
const AT = "2025-05-01T00:00:00.000Z";
const ORIGIN = "https://restore.invalid";

type Row = Record<string, any> & { id: string };
type Call = { method: string; path: string; body?: any };
/** The answer to the first request that `on` names: "GET /Agent/a", "prepare" or "restoreAgent a". */
type Answer = { on: string; status?: number; body?: unknown; raw?: string; location?: string; error?: string };

const agent = (id: string, fields: Record<string, unknown> = {}): Row =>
  ({ id, name: id, role: "agent", kind: "agent", status: "active", publicKey: "pending", createdAt: AT, updatedAt: AT, ...fields });
const owned = (id: string) => ({
  souls: [{ id: `${id}:style`, agentId: id, key: "style", value: "v", createdAt: AT }],
  memories: [1, 2].map((n) => ({ id: `${id}-m${n}`, agentId: id, content: `note ${n} of ${id}`, createdAt: AT })),
});

async function restore(options: { archived: Row[]; live?: Row[]; answers?: Answer[]; flags?: string[]; top?: Record<string, unknown>; rows?: boolean }) {
  const dir = tempDir("flair-restore-2703-");
  const lists = options.rows ? options.archived.map((row) => owned(row.id)) : [];
  const text = JSON.stringify({
    version: 1, agents: options.archived, souls: lists.flatMap((l) => l.souls), memories: lists.flatMap((l) => l.memories), ...options.top,
  });
  writeFileSync(join(dir, "a.json"), text);
  writeFileSync(join(dir, "a.json.sha256"), `${createHash("sha256").update(text).digest("hex")}  a.json\n`);
  const callsPath = join(dir, "calls.json");
  writeFileSync(callsPath, "[]");
  writeFileSync(join(dir, "driver.ts"), `
    import { Command } from ${JSON.stringify(commanderPath)};
    import { bindCli, register } from ${JSON.stringify(commandPath)};
    import { writeFileSync } from "node:fs";
    const answers = ${JSON.stringify(options.answers ?? [])};
    const rows = new Map(${JSON.stringify((options.live ?? []).map((row) => [`/Agent/${encodeURIComponent(row.id)}`, row]))});
    const calls = [];
    globalThis.fetch = async (url, init = {}) => {
      const path = new URL(String(url)).pathname;
      const method = init.method ?? "GET";
      const body = init.body === undefined ? undefined : JSON.parse(init.body);
      calls.push({ method, path, body });
      writeFileSync(${JSON.stringify(callsPath)}, JSON.stringify(calls));
      const command = path === "/AgentAdminMutation";
      const name = !command ? method + " " + path : body.op === "prepare" ? "prepare" : body.op + " " + body.id;
      const at = answers.findIndex((answer) => answer.on === name);
      if (at >= 0) {
        const [answer] = answers.splice(at, 1);
        if (answer.error) throw new Error(answer.error);
        return new Response(answer.raw ?? (answer.body === undefined ? null : JSON.stringify(answer.body)), { status: answer.status ?? 200, headers: answer.location ? { location: answer.location } : {} });
      }
      if (command && body.op === "prepare") return Response.json({ ...body, protocol: 1, mode: null, version: null });
      if (command) {
        rows.set("/Agent/" + encodeURIComponent(body.id), body.agent);
        return Response.json({ op: body.op, effect: "inserted", configured_admin: body.id === "configured" });
      }
      if (method === "GET" && path === "/Memory") return Response.json([]);
      if (method === "GET" && path.startsWith("/AdminMemoryCandidates/")) return Response.json({ candidates: [], hasMore: false });
      if (method === "PUT") rows.set(path, body);
      if (method === "DELETE") rows.delete(path);
      if (method !== "GET") return new Response(null, { status: 204 });
      return rows.has(path) ? Response.json(rows.get(path)) : new Response(null, { status: 404 });
    };
    bindCli({ credentialOpsUrl: () => "${ORIGIN}:9925", resolveHttpPort: () => { throw new Error("unexpected port lookup"); } });
    const program = new Command();
    register(program);
    await program.parseAsync(["restore", ${JSON.stringify(join(dir, "a.json"))}, "--url", "${ORIGIN}", "--admin-pass", "fixture", ...${JSON.stringify(options.flags ?? [])}], { from: "user" });
  `);
  const ambient = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(FLAIR_|HARPER_|HDB_|FABRIC_)/.test(key)));
  const child = Bun.spawn([process.execPath, join(dir, "driver.ts")], { env: { ...ambient, HOME: dir, USERPROFILE: dir }, stdout: "pipe", stderr: "pipe", timeout: 30_000 });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const calls: Call[] = JSON.parse(readFileSync(callsPath, "utf8"));
  return {
    stdout, code, calls,
    errors: stderr.split("\n").filter((line) => line !== "" && !line.startsWith("Notice: ")),
    writes: calls.filter((call) => call.method !== "GET" && call.body?.op !== "prepare").map((call) => (call.body?.op ? `${call.body.op} ${call.body.id}` : `${call.method} ${call.path}`)),
  };
}

const STOPPED = "the restore stopped before any write. No rows were changed.";
/** flair#3695: a Memory write that got no answer says what is known instead of "unavailable". */
const MEMORY_NO_ANSWER = "PUT got no answer; whether the row was written is not known; run the restore again";

describe("a server that cannot create archived agents", () => {
  for (const [name, answer] of [
    ["without the route", { status: 404 }],
    ["without the route, 405", { status: 405 }],
    ["that does not know the purpose", { status: 400, body: { error: "invalid_agent_command" } }],
  ] as const) {
    for (const flags of [[], ["--replace"], ["--dry-run"]]) {
      test(`${name} is named before the first write: ${flags[0] ?? "merge"}`, async () => {
        const result = await restore({ archived: [agent("held", { name: "new" }), agent("missing")], live: [agent("held")], rows: true, flags, answers: [{ on: "prepare", ...answer }] });
        expect(result.code).toBe(1);
        expect(result.errors).toEqual([
          `Error: the server cannot create archived agents (it does not know restoreAgent); upgrade it, then run the restore again; ${
            flags[0] === "--replace" ? "the replace stopped before any delete. No rows were deleted." : STOPPED}`,
        ]);
        expect(result.writes).toEqual([]);
        expect(result.stdout).not.toContain("Dry run complete");
      });
    }
  }

  test("is named before the deletes also when no missing agent has a usable id", async () => {
    const result = await restore({ archived: [agent("a\nb")], rows: true, flags: ["--replace"], answers: [{ on: "prepare", status: 404 }] });
    expect(result.errors).toEqual(["Error: the server cannot create archived agents (it does not know restoreAgent); upgrade it, then run the restore again; the replace stopped before any delete. No rows were deleted."]);
    expect(result.writes).toEqual([]);
  });

  test("is not asked when it holds every archived agent", async () => {
    const result = await restore({ archived: [agent("held", { name: "new" })], live: [agent("held")], answers: [{ on: "prepare", status: 404 }] });
    expect([result.code, result.errors, result.writes]).toEqual([0, [], ["PUT /Agent/held"]]);
  });

  for (const [name, answer, said] of [
    ["a refusal", { status: 403, body: { error: "forbidden" } }, "HTTP 403 forbidden"],
    ["an answer for another purpose", { body: { op: "prepare", id: "restore", for: "addPrincipal", protocol: 1, mode: null, version: null } }, "a malformed prepare answer"],
    ["no answer", { error: "disconnected" }, "transport error"],
  ] as const) {
    test(`a prepare without a clear answer stops the restore too: ${name}`, async () => {
      const result = await restore({ archived: [agent("missing")], answers: [{ on: "prepare", ...answer }] });
      expect(result.code).toBe(1);
      expect(result.errors).toEqual([`Error: the server did not confirm that it can create archived agents (${said}); ${STOPPED}`]);
      expect(result.writes).toEqual([]);
    });
  }
});

describe("the instance that was backed up", () => {
  for (const [name, top, sent] of [
    ["named", { instanceId: "flair_backed_up" }, "flair_backed_up"],
    ["an older archive", {}, null], ["null", { instanceId: null }, null], ["empty", { instanceId: "" }, null], ["no text", { instanceId: 7 }, null],
  ] as const) {
    test(`is sent with each created agent: ${name}`, async () => {
      const row = agent("missing", { admin: true });
      const result = await restore({ archived: [row], top });
      expect([result.code, result.errors]).toEqual([0, []]);
      expect(result.calls.filter((call) => call.path === "/AgentAdminMutation").map((call) => call.body)).toEqual([
        { op: "prepare", id: "restore", for: "restoreAgent" },
        { op: "restoreAgent", id: "missing", agent: row, sourceInstanceId: sent },
      ]);
    });
  }
});

describe("an agent that could not be written", () => {
  const AGAIN = "; the agent may have changed while the restore ran, run the restore again";
  const UNKNOWN = "; whether it was written is not known, run the restore again; if it says the same, restart the server first";
  const SKIPPED = "; its Souls (1) and Memories (2) were not written";
  for (const [name, answer, said] of [
    ["a field that is refused", { status: 400, body: { error: "invalid_archived_agent", field: "publicKey" } }, "POST failed (HTTP 400): invalid_archived_agent (publicKey)"],
    ["an agent that appeared", { status: 409, body: { error: "agent_already_exists" } }, `POST failed (HTTP 409): agent_already_exists${AGAIN}`],
    ["an agent that appeared at the last moment", { status: 503, body: { error: "agent_write_unavailable" } }, `POST failed (HTTP 503): agent_write_unavailable${AGAIN}`],
    ["an unknown outcome", { status: 503, body: { error: "write_outcome_unknown" } }, `POST failed (HTTP 503): write_outcome_unknown${UNKNOWN}`],
    ["no answer", { error: "disconnected" }, "POST failed (HTTP unavailable)"],
    ["a redirect", { status: 302, location: "https://elsewhere.invalid/" }, "POST was answered with HTTP 302 redirect, which restore does not follow; no request was sent to the redirected location"],
    ["an error name with control characters", { status: 500, body: { error: "a\nb\u001b[2J" } }, "POST failed (HTTP 500): a\\u{0a}b\\u{1b}[2J"],
  ] as const) {
    test(`merge does not write the rows of an agent that was not created: ${name}`, async () => {
      const result = await restore({ archived: [agent("bad"), agent("good")], rows: true, answers: [{ on: "restoreAgent bad", ...answer }] });
      expect(result.code).toBe(1);
      expect(result.errors).toEqual([`Error: Agent bad (agent bad): ${said}${SKIPPED}`]);
      expect(result.writes).toEqual(["restoreAgent bad", "restoreAgent good", "PUT /Soul/good%3Astyle", "PUT /Memory/good-m1", "PUT /Memory/good-m2"]);
      expect(result.calls.slice(-4).map((call) => call.path)).toEqual(["/Agent/good", "/Soul/good%3Astyle", "/Memory/good-m1", "/Memory/good-m2"]);
    });
  }

  test("replace writes them back, since it deleted them before", async () => {
    const result = await restore({ archived: [agent("bad")], rows: true, flags: ["--replace"], answers: [{ on: "restoreAgent bad", status: 409, body: { error: "agent_already_exists" } }] });
    expect(result.errors).toEqual([`Error: Agent bad (agent bad): POST failed (HTTP 409): agent_already_exists${AGAIN}`]);
    expect(result.writes.slice(-4)).toEqual(["restoreAgent bad", "PUT /Soul/bad%3Astyle", "PUT /Memory/bad-m1", "PUT /Memory/bad-m2"]);
  });

  for (const [status, error, tail] of [
    [404, "agent_put_requires_existing", AGAIN + SKIPPED],
    [409, "stored_row_changed", AGAIN],
    [503, "write_outcome_unknown", UNKNOWN],
    [500, "other", ""],
  ] as const) {
    test(`an update that is refused with ${status}`, async () => {
      const result = await restore({ archived: [agent("held", { name: "new" })], live: [agent("held")], rows: true, answers: [{ on: "PUT /Agent/held", status, body: { error } }] });
      expect(result.errors).toEqual([`Error: Agent held (agent held): PUT failed (HTTP ${status}): ${error}${tail}`]);
      expect(result.writes.length).toBe(tail.includes(SKIPPED) ? 1 : 4);
    });
  }

  test("a created agent that reads back different is named with the field, not its value", async () => {
    const result = await restore({ archived: [agent("new")], answers: [{ on: "GET /Agent/new", status: 404 }, { on: "GET /Agent/new", body: agent("new", { name: "SENTINEL", status: null }) }] });
    expect(result.code).toBe(1);
    expect(result.errors).toEqual(["Error: Agent new (agent new): GET verification failed (field mismatch: name, status)"]);
  });
});

describe("the first read of an archived agent", () => {
  const NO_ROW = "the live row read did not answer this Agent's row";
  for (const [name, answer, said] of [
    ["an error", { status: 503, body: { error: "other" } }, "GET of the live row failed (HTTP 503)"],
    ["an error with the row in it", { status: 503, body: agent("held") }, "GET of the live row failed (HTTP 503)"],
    ["no answer", { error: "disconnected" }, "GET of the live row failed (unavailable)"],
    ["no JSON", { raw: "<html>" }, "GET of the live row failed (unavailable)"],
    ["null", { body: null }, NO_ROW], ["another agent's row", { body: agent("other") }, NO_ROW],
  ] as const) {
    for (const flags of [[], ["--dry-run"]]) {
      test(`stops a merge before prepare and any write: ${name} ${flags.join("")}`, async () => {
        const result = await restore({ archived: [agent("held", { name: "new" }), agent("missing")], live: [agent("held")], rows: true, flags, answers: [{ on: "GET /Agent/held", ...answer }] });
        expect([result.code, result.errors]).toEqual([1, [`Error: Agent held (agent held): ${said}; ${STOPPED}`]]);
        expect(result.calls.map((call) => `${call.method} ${call.path}`)).toEqual(["GET /Agent/held"]);
        expect(result.stdout).not.toContain("Dry run complete");
      });
    }
  }
});

describe("the second read of a stored agent, directly before its update", () => {
  const live = agent("held");
  const NOT_WRITTEN = "Error: Agent held (agent held): not written, since the agent changed or could not be read again while the restore ran; run the restore again";
  const again = (answer: Omit<Answer, "on">, more: Answer[] = []) =>
    restore({ archived: [agent("held", { name: "new" })], live: [live], rows: true, answers: [{ on: "GET /Agent/held", body: live }, { on: "GET /Agent/held", ...answer }, ...more] });

  for (const [name, answer] of [
    ["a changed role", { body: { ...live, role: "admin", admin: true } }],
    ["a changed status", { body: { ...live, status: "deactivated" } }],
    ["another agent's row", { body: { ...live, id: "other" } }],
    ["an error", { status: 500, body: { error: "other" } }],
    ["an error with the row in it", { status: 503, body: live }],
    ["no answer", { error: "disconnected" }],
    ["a redirect", { status: 302, location: "https://elsewhere.invalid/" }],
    ["no body", {}], ["no JSON", { raw: "<html>" }], ["null", { body: null }], ["a list", { body: [live] }], ["a text", { body: "held" }],
  ] as const) {
    test(`stops the update: ${name}`, async () => {
      const result = await again(answer);
      expect([result.code, result.errors]).toEqual([1, [NOT_WRITTEN]]);
      expect(result.writes).toEqual(["PUT /Soul/held%3Astyle", "PUT /Memory/held-m1", "PUT /Memory/held-m2"]);
      expect(result.calls.filter((call) => call.path === "/Agent/held").length).toBe(2);
    });
  }

  test("lets it go on over a change that restore does not compare", async () => {
    const result = await again({ body: { ...live, updatedAt: "2026-01-01T00:00:00.000Z" } });
    expect([result.code, result.errors, result.writes[0]]).toEqual([0, [], "PUT /Agent/held"]);
  });

  test("leaves a missing agent to the answer of the PUT", async () => {
    const result = await again({ status: 404 }, [{ on: "PUT /Agent/held", status: 404, body: { error: "agent_put_requires_existing" } }]);
    expect(result.errors).toEqual(["Error: Agent held (agent held): PUT failed (HTTP 404): agent_put_requires_existing; the agent may have changed while the restore ran, run the restore again; its Souls (1) and Memories (2) were not written"]);
    expect(result.writes).toEqual(["PUT /Agent/held"]);
  });
});

describe("text from the archive in a refusal is escaped", () => {
  const RAW = "x\n\u001b[2J", SHOWN = "x\\u{0a}\\u{1b}[2J";
  const soul = { id: RAW, agentId: "a", key: "style", value: "v", scopeTag: "s", createdAt: AT };
  const SCOPE = `Error: Soul ${SHOWN}: the archived row supplies a non-empty scopeTag or tags array, which the Soul scope-field rule refuses; edit that row in the archive, then re-run; no rows were deleted`;

  test("the kind of an agent", async () => {
    const result = await restore({ archived: [agent("a", { kind: RAW })] });
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain(`the supplied Agent kind "${SHOWN}" is not`);
  });

  test("the id of a Soul that --replace refuses", async () => {
    const result = await restore({ archived: [agent("a")], top: { souls: [soul] }, flags: ["--replace"] });
    expect(result.errors).toEqual([SCOPE]);
  });

  test("the same before a listing that cannot be read, and the owner in the error of that listing", async () => {
    const souls = [soul, { id: "s", agentId: RAW, key: "style", value: "v", createdAt: AT }];
    const result = await restore({ archived: [agent("a")], top: { souls }, flags: ["--replace"], answers: [{ on: "GET /Memory", body: [7] }] });
    expect(result.errors.slice(0, 2)).toEqual([SCOPE, `Error: the Memory listing for agent ${SHOWN} carries a row that is not an object`]);
    expect(result.errors).toHaveLength(3);
  });
});

describe("a Memory that the server marked with a write-back", () => {
  const marked = { ...owned("a"), memories: owned("a").memories.map((row, i) => ({ ...row, usageCount: 3, writeBackWriteId: ["mark", null][i] })) };
  const sent = owned("a").memories.map((row) => ({ ...row, usageCount: 3 }));
  const puts = (calls: Call[]) => calls.filter((call) => call.method === "PUT" && call.path.startsWith("/Memory/")).map((call) => call.body);
  for (const flags of [[], ["--replace"]]) {
    test(`is sent without the mark, also when it is null: ${flags[0] ?? "merge"}`, async () => {
      const result = await restore({ archived: [agent("a")], top: marked, flags });
      expect([result.code, result.errors]).toEqual([0, []]);
      expect(puts(result.calls)).toStrictEqual(sent);
    });
  }

  const four = ["promotionStatus", "promotedAt", "promotedBy", "promotionContentHash"];
  const nulls = Object.fromEntries(four.map((field) => [field, null]));
  const [row] = owned("a").memories;
  test("is sent without the promotion fields when none of the four has a value", async () => {
    const memories = [{ ...row, id: "nulls", ...nulls }, { ...row, id: "one-null", promotedBy: null }];
    const result = await restore({ archived: [agent("a")], top: { memories } });
    expect(result.code).toBe(0);
    expect(puts(result.calls)).toStrictEqual([{ ...row, id: "nulls" }, { ...row, id: "one-null" }]);
  });

  test("is sent with all of them when one has a value", async () => {
    const memories = four.map((field) => ({ ...row, id: field, ...nulls, [field]: field === "promotionStatus" ? "approved" : "x" }));
    const result = await restore({ archived: [agent("a")], top: { memories } });
    expect(puts(result.calls)).toStrictEqual(memories);
  });

  test("is written back without it when a later DELETE fails", async () => {
    const result = await restore({ archived: [agent("a")], top: marked, flags: ["--replace"], answers: [{ on: "DELETE /Memory/a-m2", status: 500 }] });
    expect(result.code).toBe(1);
    expect(puts(result.calls)).toStrictEqual(sent.slice(0, 1));
  });
});

// flair#3600: the PUT and the read-back get canned answers here; what a real server answers is in the integration file.
describe("a Memory in which the server redacted text", () => {
  const SECRET = `ghp_${"c".repeat(24)}`;
  const [plain] = owned("a").memories;
  const old = { ...plain, id: "old", content: `Use ${SECRET}.`, trigger: "t", summary: null, type: "note", contentHash: "h1", embedding: [0.1], embeddingModel: "m1" };
  const TEXT = "Use [redacted].";
  const stored = { ...old, content: TEXT, contentHash: "h2", embedding: [0.2], embeddingModel: "m2" };
  const LINE = "  Memories stored with redacted text, since the server replaces what looks like a secret (1): old";
  const says = (more: Record<string, unknown>) => ({ id: "old", written: true, ...more });
  const run = (put: unknown, back: unknown, flags: string[] = [], more: Answer[] = [], others: Row[] = []) => restore({
    archived: [agent("a")], top: { memories: [plain, old, ...others] }, flags, answers: [{ on: "PUT /Memory/old", body: put }, { on: "GET /Memory/old", body: back }, ...more],
  });
  const named = (result: Awaited<ReturnType<typeof run>>) => result.stdout.split("\n").filter((line) => line.includes("redacted text"));
  const quiet = (result: Awaited<ReturnType<typeof run>>) => {
    for (const text of [SECRET, TEXT, "[redacted]", "invented"]) expect(result.stdout + result.errors.join("\n")).not.toContain(text);
  };

  for (const flags of [[], ["--replace"]]) {
    test(`is named, and counts as restored: ${flags[0] ?? "merge"}`, async () => {
      const result = await run(says({ redactedValues: 1, stored: { content: TEXT } }), stored, flags);
      expect([result.code, result.errors, named(result)]).toEqual([0, [], [LINE]]);
      expect(result.stdout).toMatch(/Memories restored\s+2\/2/);
      quiet(result);
    });
  }

  for (const [name, put, back, fields] of [
    ["another field differs too", { redactedValues: 1, stored: { content: TEXT } }, { ...stored, type: "other" }, "type"],
    ["the text here is not the one that the write reported", { redactedValues: 1, stored: { content: TEXT } }, { ...stored, content: "Use another." }, "content"],
    ["the archived text is still here", { redactedValues: 1, stored: { content: TEXT } }, { ...stored, content: old.content }, "content"],
    ["the write reported only a text that did not change", { redactedValues: 1, stored: { trigger: "t" } }, stored, "content, contentHash, embedding, embeddingModel"],
    ["the write reported no changed text, and the archived text is here", { redactedValues: 1, stored: { trigger: "t" } }, { ...stored, content: old.content }, "contentHash, embedding, embeddingModel"],
    ["the write reported fields that the archive has no text for", { redactedValues: 1, stored: { content: TEXT, summary: "invented", type: "invented" } }, { ...stored, summary: "invented", type: "invented" }, "type, summary"],
    ["the write did not report the text", { redactedValues: 1 }, stored, "content, contentHash, embedding, embeddingModel"],
    ["the write reported no redaction", { stored: { content: TEXT } }, stored, "content, contentHash, embedding, embeddingModel"],
    ["the write reported zero redacted values", { redactedValues: 0, stored: { content: TEXT } }, stored, "content, contentHash, embedding, embeddingModel"],
    ["the write reported a negative count", { redactedValues: -1, stored: { content: TEXT } }, stored, "content, contentHash, embedding, embeddingModel"],
  ] as const) {
    test(`is a mismatch when ${name}`, async () => {
      const result = await run(says(put), back);
      expect([result.code, result.errors, named(result)]).toEqual([1, [`Error: Memory old (agent a): GET verification failed (field mismatch: ${fields})`], []]);
      quiet(result);
    });
  }

  test("its hash and its vector are left out only if content or trigger was replaced", async () => {
    const same = { contentHash: "h1", embedding: [0.1], embeddingModel: "m1" };
    const other = { contentHash: "h2", embedding: [0.2], embeddingModel: "m2" };
    for (const [field, vector, problem] of [["summary", same, ""], ["summary", other, "contentHash, embedding, embeddingModel"], ["trigger", other, ""], ["content", other, ""]] as const) {
      const archived = { ...old, content: "plain", [field]: `Use ${SECRET}.` };
      const result = await restore({
        archived: [agent("a")], top: { memories: [archived] },
        answers: [{ on: "PUT /Memory/old", body: says({ redactedValues: 1, stored: { content: "plain", trigger: "t", [field]: TEXT } }) }, { on: "GET /Memory/old", body: { ...archived, [field]: TEXT, ...vector } }],
      });
      expect([field, result.code, result.errors, named(result)]).toEqual(problem
        ? [field, 1, [`Error: Memory old (agent a): GET verification failed (field mismatch: ${problem})`], []]
        : [field, 0, [], [LINE]]);
      quiet(result);
    }
  });

  test("is named when all three texts are redacted, also when another row is refused", async () => {
    const [secret, text] = [`Use ${SECRET}.`, { content: TEXT, summary: TEXT, trigger: TEXT }];
    for (const [back, problem, line] of [
      [{}, [], [LINE]],
      [{ summary: secret, trigger: secret }, ["Error: Memory old (agent a): GET verification failed (field mismatch: trigger, summary)"], []],
    ] as const) {
      const result = await restore({
        archived: [agent("a")], top: { souls: owned("a").souls, memories: [{ ...old, content: secret, summary: secret, trigger: secret }] },
        answers: [{ on: "PUT /Soul/a%3Astyle", status: 403 }, { on: "PUT /Memory/old", body: says({ redactedValues: 3, stored: text }) }, { on: "GET /Memory/old", body: { ...stored, ...text, ...back } }],
      });
      expect([result.code, result.errors, named(result)]).toEqual([1, ["Error: Soul a:style (agent a): PUT failed (HTTP 403)", ...problem], [...line]]);
      quiet(result);
    }
  });

  test("two of them with different texts share one line", async () => {
    const [second, text] = [{ ...old, id: "second", content: `Keep ${SECRET}.` }, "Keep [redacted]."];
    const result = await run(says({ redactedValues: 1, stored: { content: TEXT } }), stored, [], [
      { on: "PUT /Memory/second", body: { id: "second", written: true, redactedValues: 1, stored: { content: text } } }, { on: "GET /Memory/second", body: { ...stored, id: "second", content: text } },
    ], [second]);
    expect([result.code, result.errors, named(result)]).toEqual([0, [], [`${LINE.replace("(1)", "(2)")}, second`]]);
    expect(result.stdout).toMatch(/Memories restored\s+3\/3/);
    quiet(result);
  });

  test("is compared and named in the same way when it is written back after a failed DELETE", async () => {
    const memories = [old, plain];
    const redacts = { redactedValues: 1, stored: { content: TEXT } };
    for (const [put, back, problem, line] of [
      [redacts, stored, "", [LINE]],
      [redacts, { ...stored, content: "Use another." }, "content", []],
      [{ redactedValues: 1, stored: { trigger: "t" } }, { ...stored, content: old.content }, "contentHash, embedding, embeddingModel", []],
      [redacts, { ...stored, content: old.content, type: "other" }, "content, type", []],
      [{ redactedValues: 1, stored: { trigger: "t" } }, old, "", []],
      [{}, stored, "content, contentHash, embedding, embeddingModel", []],
    ] as const) {
      const result = await restore({
        archived: [agent("a")], top: { memories }, flags: ["--replace"],
        answers: [{ on: "DELETE /Memory/a-m1", status: 500 }, { on: "PUT /Memory/old", body: says(put) }, { on: "GET /Memory/old", body: back }],
      });
      expect(result.code).toBe(1);
      expect(result.errors).toEqual(["Error: a Memory DELETE failed; no Soul row was deleted.", "Error: Memory a-m1 (agent a): DELETE failed (HTTP 500)",
        ...(problem ? [`Error: Memory old (agent a): could not be restored after a later DELETE failed: GET verification failed (field mismatch: ${problem})`] : [])]);
      expect(named(result)).toEqual([...line]);
      quiet(result);
    }
  });
});

describe("a Soul or a Memory whose write failed", () => {
  const { souls: [soul], memories: [memory, later] } = owned("a");
  const MODES = [[], ["--replace"]];
  const changedRow = { error: "stored_row_changed", message: "Memory row did not match the expected state" };
  const busy = { error: "instruction_version_busy", message: "another instruction write is still in progress; retry" };
  const reads = (calls: Call[], path: string) => calls.filter((call) => call.method === "GET" && call.path === path).length;
  for (const [table, row, path] of [["Soul", soul, "/Soul/a%3Astyle"], ["Memory", memory, "/Memory/a-m1"]] as const) {
    test(`${table}: a refused one gives one line and is not read back`, async () => {
      for (const flags of MODES) for (const status of [400, 403, 404, 408, 410, 499]) {
        const result = await restore({ archived: [agent("a")], top: { souls: [soul], memories: [memory] }, flags, answers: [{ on: `PUT ${path}`, status }] });
        expect([result.code, result.errors]).toEqual([1, [`Error: ${table} ${row!.id} (agent a): PUT failed (HTTP ${status})`]]);
        expect(reads(result.calls, path)).toBe(0);
      }
    });

    test(`${table}: after a 409, a 5xx, a redirect or no answer to an ordinary PUT it is read back`, async () => {
      for (const flags of MODES) for (const [answer, said] of [
        [{ status: 409, body: table === "Soul" ? busy : changedRow }, `PUT failed (HTTP 409)${table === "Soul" ? ": instruction_version_busy" : ""}`],
        [{ status: 409 }, "PUT failed (HTTP 409)"],
        [{ status: 500 }, "PUT failed (HTTP 500)"],
        [{ status: 503 }, "PUT failed (HTTP 503)"],
        [{ error: "disconnected" }, table === "Memory" ? MEMORY_NO_ANSWER : "PUT failed (HTTP unavailable)"],
        [{ status: 307, location: "https://elsewhere.invalid/" }, "PUT was answered with HTTP 307 redirect, which restore does not follow; no request was sent to the redirected location"],
      ] as const) {
        const result = await restore({ archived: [agent("a")], top: { souls: [soul], memories: [memory] }, flags, answers: [{ on: `PUT ${path}`, ...answer }] });
        const label = `Error: ${table} ${row!.id} (agent a): `;
        expect([result.code, result.errors]).toEqual([1, [label + said, `${label}GET failed (HTTP 404): verification failed`]]);
        expect(reads(result.calls, path)).toBe(1);
      }
    });
  }

  test("a Memory whose write is answered with 409 stays a failure when the read finds it", async () => {
    const label = "Error: Memory a-m1 (agent a): ";
    for (const flags of MODES) for (const [content, more] of [[memory!.content, []], ["another text", [`${label}GET verification failed (field mismatch: content)`]]] as const) {
      const answers = [{ on: "PUT /Memory/a-m1", status: 409, body: changedRow }, { on: "GET /Memory/a-m1", body: { ...memory, content } }];
      const result = await restore({ archived: [agent("a")], top: { memories: [memory] }, flags, answers });
      expect([result.code, result.errors]).toEqual([1, [`${label}PUT failed (HTTP 409)`, ...more]]);
      expect(result.stdout).not.toContain("Restore complete");
      expect(reads(result.calls, "/Memory/a-m1")).toBe(1);
    }
  });

  test("a Memory that is refused when it is written back after a failed DELETE is named, and not read back", async () => {
    const answers = [{ on: "DELETE /Memory/a-m2", status: 500 }, { on: "PUT /Memory/a-m1", status: 409, body: changedRow }];
    const result = await restore({ archived: [agent("a")], top: { souls: [soul], memories: [memory, later] }, flags: ["--replace"], answers });
    expect([result.code, result.errors]).toEqual([1, ["Error: a Memory DELETE failed; no Soul row was deleted.", "Error: Memory a-m2 (agent a): DELETE failed (HTTP 500)",
      "Error: Memory a-m1 (agent a): could not be restored after a later DELETE failed (PUT HTTP 409)"]]);
    expect(reads(result.calls, "/Memory/a-m1")).toBe(0);
  });

  test("a skill assignment with a source that the server does not accept is named with what to do, without the source", async () => {
    const assignment = { ...soul!, id: "a:skill-assignment", key: "skill-assignment", value: "a-skill", metadata: JSON.stringify({ source: "/tmp/old-place" }) };
    for (const [error, more] of [
      ["skill_source_not_durable", "; the server does not accept a source in a temporary directory: assign the skill again from a durable source"],
      ["skill_opt_out_not_boolean", ""],
    ]) {
      const answers = [{ on: "PUT /Soul/a%3Askill-assignment", status: 400, body: { error, path: "/tmp/old-place", message: "skill source is not durable: /tmp/old-place" } }];
      const result = await restore({ archived: [agent("a")], top: { souls: [assignment], memories: [] }, answers });
      expect([result.code, result.errors]).toEqual([1, [`Error: Soul a:skill-assignment (agent a): PUT failed (HTTP 400): ${error}${more}`]]);
      expect(result.stdout + result.errors.join("\n")).not.toContain("old-place");
      expect(reads(result.calls, "/Soul/a%3Askill-assignment")).toBe(0);
    }
  });
});

describe("what is printed before the first write", () => {
  test("an id is escaped, and each line has its count", async () => {
    const id = "x\n  Becomes an administrator (1): y\u202e";
    const result = await restore({ archived: [agent(id, { role: "admin" }), agent("b", { role: "admin" })], flags: ["--dry-run"] });
    const shown = "x\\u{0a}  Becomes an administrator (1): y\\u{202e}, b";
    expect(result.stdout.split("\n").filter((line) => line.includes("): "))).toEqual([`  Agents to create (2): ${shown}`, `  Becomes an administrator (2): ${shown}`]);
  });

  test("prepare is asked for an unusable id too, and the server's refusal names the agent", async () => {
    const answers = [{ on: "restoreAgent a\nb", status: 400, body: { error: "invalid_agent_id" } }];
    const result = await restore({ archived: [agent("a\nb")], answers });
    expect(result.calls.filter((call) => call.body?.op === "prepare")).toHaveLength(1);
    expect(result.errors).toEqual(["Error: Agent a\\u{0a}b (agent a\\u{0a}b): POST failed (HTTP 400): invalid_agent_id; its Souls (0) and Memories (0) were not written"]);
  });

  test("a stored agent without a key is named with both ways to go on", async () => {
    const result = await restore({ archived: [agent("a", { publicKey: "archived" })], live: [agent("a")], flags: ["--dry-run"] });
    expect(result.stdout).toContain(`  Left as stored, since the stored agent has no public key yet (1): a
    The archived Souls and Memories are written. For the archived key, run flair agent remove <id> --keep-keys and restore again; the removal also deletes Memories and Souls that the archive does not hold. For a new key, run flair agent rotate-key <id>.
`);
  });

  test("an agent that the server's configuration makes an administrator is named", async () => {
    const result = await restore({ archived: [agent("configured"), agent("plain")] });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("  Administrator by the server's FLAIR_ADMIN_AGENTS, whatever its row says (1): configured\n");
  });
});

describe("the comparison of Agent rows", () => {
  const row = agent("a", { subjects: ["x"], runtime: "headless" });
  const every = ["id", "name", "displayName", "kind", "type", "status", "publicKey", "defaultTrustTier", "role", "runtime", "runtimeEndpoint", "subjects", "createdAt"];
  for (const [name, archived, stored, fields] of [
    ["equal rows", row, { ...row, updatedAt: "later", admin: false, originatorInstanceId: "flair_x", _syncedFrom: "flair_y" }, []],
    ["another value", row, { ...row, subjects: ["y"], defaultTrustTier: "endorsed" }, ["defaultTrustTier", "subjects"]],
    ["another value in every field", Object.fromEntries(every.map((field) => [field, "x"])), {}, every],
    ["a stored field that the archive does not have", agent("a"), row, ["runtime", "subjects"]],
    ["an absent and an active status", { ...row, status: undefined }, row, []],
    ["an absent and a null status", { ...row, status: undefined }, { ...row, status: null }, ["status"]],
    ["a deactivated and a null status", { ...row, status: "deactivated" }, { ...row, status: null }, []],
    ["a creation time that the archive does not have", (({ createdAt, ...rest }) => rest)(row), row, []],
  ] as const) {
    test(name, () => expect(comparePreservedFields("Agent", archived, stored)).toEqual([...fields]));
  }
});

test("the prepare answer for a restore names no creation mode", () => {
  const command = { op: "prepare", id: "a", for: "restoreAgent" } as const;
  const body = { ...command, protocol: 1, version: null };
  expect(verifyAgentPrepareBody({ ...body, mode: null }, command)).toEqual({ verdict: "prepared", mode: null, version: null });
  expect(verifyAgentPrepareBody({ ...body, mode: "ordinary" }, command).verdict).toBe("invalid");
});
