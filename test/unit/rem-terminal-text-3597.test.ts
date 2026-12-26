/**
 * rem-terminal-text-3597.test.ts — flair#3597: human `flair rem` candidates,
 * nightly reports and restore results no longer print raw control or format
 * characters from stored and server text, except line breaks.
 *
 * Most cases run the built CLI against a local HTTP listener whose answers
 * carry U+202E and an escape character in the fields the command prints. Some
 * cases use a closed connection or a real archive. The reflection prompt is
 * printed as the server sends it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create as createTar } from "tar";
import nacl from "tweetnacl";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { childOverranDeadline, cliLeg } from "../helpers/child-deadline.js";
import { harperShapedFronts } from "../helpers/harper-shaped-instance.ts";
import { nodeBin } from "../helpers/node-runtime.js";
import { tempDir } from "../helpers/temp-dir.ts";
import { createSnapshot } from "../../src/rem/snapshot.js";

const CLI_PATH = join(import.meta.dirname ?? __dirname, "..", "..", "dist", "cli.js");
const AGENT_ID = "agent-a";
const RAW = /[\u202e\u001b]/;
/** What the JSON output adds to a claim with an open bracket. */
const FLAG = "structurally incomplete (unclosed '['); the unattended auto-promote path refuses this";
/** A stored value named `name`, and how the commands show it. */
const text = (name: string) => `${name}\u202e\u001b[2K`;
const shown = (name: string) => `${name}\\u{202e}\\u{1b}[2K`;
/** The same value in the shared REST error text, which leaves the escape character out. */
const refused = (name: string) => `${name}\\u{202e}[2K`;

type Answer = { status?: number; body?: unknown; raw?: string; hang?: true; thenClose?: true };
/** The answers by request line; several are given in turn, the last one again. Any other request gets `{}`. */
let answers: Record<string, Answer | Answer[]> = {};
let seen: string[] = [];
let listener: Server;
let url = "";
let root = "";
let home = "";
let passFile = "";
const fronts = harperShapedFronts();

function serve(): Promise<Server> {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const line = `${req.method} ${req.url}`;
      seen.push(line);
      const given = answers[line];
      const answer = (Array.isArray(given) ? (given.length > 1 ? given.shift() : given[0]) : given) ?? {};
      if (answer.hang) return;
      res.writeHead(answer.status ?? 200, { "Content-Type": "application/json", Connection: "close" });
      res.end(answer.raw ?? JSON.stringify(answer.body ?? {}));
      if (answer.thenClose) server.close();
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}
const urlOf = (server: Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

function flair(args: string[], extra: Record<string, string> = {}): Promise<{ code: number | null; stdout: string; stderr: string; detail: string }> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !/^(FLAIR_|HDB_)/.test(key)) env[key] = value;
  Object.assign(env, { HOME: home, FLAIR_URL: url, FLAIR_REQUEST_TIMEOUT_MS: "2000", NO_COLOR: "1" }, extra);
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const child = spawn(nodeBin({ env, cwd: home }), [CLI_PATH, "rem", ...args], { cwd: home, env, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
    let [stdout, stderr] = ["", ""];
    child.stdout.on("data", (data) => { stdout += data; });
    child.stderr.on("data", (data) => { stderr += data; });
    child.on("close", (code, signal) => {
      if (signal !== null) return reject(new Error(childOverranDeadline("flair CLI", cliLeg(args), 30_000, { status: code, signal, elapsedMs: Date.now() - startedAt, stdout, stderr })));
      resolve({ code, stdout, stderr, detail: `stdout:\n${stdout}\nstderr:\n${stderr}\nrequests:\n${seen.join("\n")}` });
    });
  });
}

const snapshot = (day: string, memories: Record<string, unknown>[], soul: object[]) => createSnapshot({
  agentId: AGENT_ID, flairVersion: "0.0.0-test", memories, soul: soul as never, pendingCandidateCount: 0,
  rootOverride: join(home, ".flair", "snapshots"), nowOverride: new Date(`${day}T00:00:00.000Z`),
});

/** Run a command against `given`; it exits with `code`, prints each of `lines` as one or more whole lines, and no raw character. */
async function prints(args: string[], given: typeof answers, code: number, lines: string[], extra?: Record<string, string>): Promise<string> {
  answers = given;
  seen = [];
  const run = await flair(args, extra);
  expect(run.code, run.detail).toBe(code);
  const output = run.stdout + run.stderr;
  for (const line of lines) expect(`\n${output}`, run.detail).toContain(`\n${line}\n`);
  expect(output, run.detail).not.toMatch(RAW);
  return output;
}

beforeAll(async () => {
  ensureCliBuild();
  root = mkdtempSync(join(tmpdir(), "flair-3597-text-"));
  home = join(root, "home");
  mkdirSync(join(home, ".flair", "keys"), { recursive: true });
  writeFileSync(join(home, ".flair", "keys", `${AGENT_ID}.key`), Buffer.from(nacl.sign.keyPair().secretKey.slice(0, 32)), { mode: 0o600 });
  passFile = join(root, "admin-pass");
  writeFileSync(passFile, "stub-pass", { mode: 0o600 });
  listener = await serve();
  url = urlOf(listener);
}, 120_000);
afterEach(() => fronts.stopAll());
afterAll(() => {
  listener?.closeAllConnections();
  listener?.close();
  if (root) rmSync(root, { recursive: true, force: true });
});

const AGENT = ["--agent", AGENT_ID];
const consolidation = { body: { candidates: ["promote", "archive"].map((suggestion) => ({ suggestion, memory: { id: text(`${suggestion}-id`) }, reason: text(`${suggestion}-why`) })) } };
const error = { body: { error: text("no") } };
const failure = { status: 500, body: { error: text("no") } };

test("rem light", async () => {
  await prints(["light", ...AGENT], { "POST /ConsolidateMemories": consolidation }, 0, [
    `    [${shown("promote-id")}] ${shown("promote-why")}`, `    [${shown("archive-id")}] ${shown("archive-why")}`,
  ]);
  await prints(["light", ...AGENT], { "POST /MemoryMaintenance": error }, 1, [`Maintenance error: ${shown("no")}`]);
  await prints(["light", ...AGENT], { "POST /ConsolidateMemories": error }, 1, [`Consolidation error: ${shown("no")}`]);
  await prints(["light", ...AGENT], { "POST /MemoryMaintenance": failure }, 1, [`Error: HTTP 500: ${refused("no")}`]);
}, 130_000);

test("rem rapid", async () => {
  const reflect = "POST /ReflectMemories";
  await prints(["rapid", ...AGENT], { [reflect]: { body: { model: text("model"), candidates: [{ id: text("id"), claim: `${text("claim")}\nmore` }] } } }, 0, [
    `Model:      ${shown("model")}`, `  [${shown("id")}] ${shown("claim")}\\u{0a}more`,
  ]);
  await prints(["rapid", ...AGENT], { [reflect]: { status: 502, body: { error: "distillation_failed", detail: text("no") } } }, 1, [`Reflection error: distillation failed — ${refused("no")}`]);
  await prints(["rapid", ...AGENT], { [reflect]: { status: 503, body: { error: `No generative backend configured ${text("no")}` } } }, 1, [`Reflection error: No generative backend configured ${refused("no")}`]);
  await prints(["rapid", ...AGENT], { [reflect]: failure }, 1, [`Error: ${refused("no")}`]);
  await prints(["rapid", "--prompt-only", ...AGENT], { [reflect]: { body: { suggestedTags: [text("tag"), "b"], prompt: "a\n\tb" } } }, 0, [`Tags: ${shown("tag")}, b`, "a", "\tb"]);
  await prints(["rapid", "--prompt-only", ...AGENT], { [reflect]: error }, 1, [`Reflection error: ${shown("no")}`]);
  await prints(["rapid", "--prompt-only", ...AGENT], { [reflect]: failure }, 1, [`Error: HTTP 500: ${refused("no")}`]);
}, 160_000);

test("rem restorative", async () => {
  const prompt = "first\n\tsecond \u{1f468}\u200d\u{1f469}";
  await prints(["restorative", ...AGENT], { "POST /ConsolidateMemories": consolidation, "POST /ReflectMemories": { body: { suggestedTags: [text("tag")], prompt } } }, 0, [
    `    promote [${shown("promote-id")}] ${shown("promote-why")}`, `    archive [${shown("archive-id")}] ${shown("archive-why")}`, `  Tags: ${shown("tag")}`,
    `--- Reflection Prompt ---\n${prompt}\n--- End Prompt ---`,
  ]);
  await prints(["restorative", ...AGENT], { "POST /MemoryMaintenance": error }, 1, [`Maintenance error: ${shown("no")}`]);
  await prints(["restorative", ...AGENT], { "POST /ConsolidateMemories": error }, 1, [`Consolidation error: ${shown("no")}`]);
  await prints(["restorative", ...AGENT], { "POST /ReflectMemories": error }, 1, [`Reflection error: ${shown("no")}`]);
  await prints(["restorative", ...AGENT], { "POST /MemoryMaintenance": failure }, 1, [`Error: HTTP 500: ${refused("no")}`]);
}, 160_000);

describe("rem candidates", () => {
  const list = (...flags: string[]) => ["candidates", ...AGENT, "--ops-port", String((listener.address() as AddressInfo).port), "--admin-pass-file", passFile, ...flags];
  const human = { FLAIR_OUTPUT: "human" };
  const rows = [
    { id: text("id-1"), status: "promoted", claim: `${text("first")}\n  id-9  ✓ promoted`, target: text("soul"), reviewerId: text("reviewer-1"), generatedAt: "3" },
    { id: text("id-2"), status: "rejected", claim: "second.", reviewerId: text("reviewer-2"), generatedAt: "2" },
    { id: text("id-3"), status: "pending", claim: "third.", generatedBy: text("model"), supersedes: text("id-0"), generatedAt: "1" },
  ];

  test("each LF-separated line of a claim is shown below its candidate", async () => {
    const output = await prints(list(), { "POST /": { body: rows } }, 0, [
      `  ${shown("id-1")}  ✓ promoted → ${shown("soul")} by ${shown("reviewer-1")} —\n    ${shown("first")}\n      id-9  ✓ promoted`,
      `  ${shown("id-2")}  ✗ rejected by ${shown("reviewer-2")} —`,
      `    (supersedes ${shown("id-0")} — recurring proposal)`,
    ], human);
    expect(output).toContain(`  ${shown("id-3")}  ○ pending — ${shown("model")} `);
  }, 40_000);

  test("a refusal and an answer that is not JSON", async () => {
    await prints(list(), { "POST /": { status: 500, raw: text("no") } }, 1, [`✗ 500 ${shown("no")}`], human);
    expect(await prints(list(), { "POST /": { raw: text("no") } }, 1, [], human)).toContain("\\u{202e}");
  }, 70_000);

  test("--json has the stored values, also where the human form is the default", async () => {
    answers = { "POST /": { body: rows } };
    const run = await flair(list("--json"), human);
    const candidates = rows.map((row, n) => ({ ...row, incompleteFlag: [FLAG, null, null][n] }));
    expect([run.code, run.stdout], run.detail).toEqual([0, `${JSON.stringify({ agentId: AGENT_ID, status: "pending", count: 3, candidates }, null, 2)}\n`]);
  }, 40_000);
});

describe("rem promote and rem reject", () => {
  const stored = "GET /MemoryCandidate/c1";
  const soul = ["promote", "c1", "--rationale", "r", "--to", "soul", "--key", "k"];
  const memory = ["promote", "c1", "--rationale", "r", "--to", "memory"];
  const reject = ["reject", "c1", "--reason", "r"];
  const pending = { id: "c1", status: "pending", agentId: text("agent"), claim: "claim." };
  const soulId = `${shown("agent")}-k`;

  test("the decision that a candidate already has", async () => {
    await prints(soul, { [stored]: { body: { status: "promoted", target: text("soul"), reviewerId: `${text("reviewer")}\nnext` } } }, 1, [`Error: candidate c1 already promoted (target=${shown("soul")}, reviewer=${shown("reviewer")}\\u{0a}next)`]);
    await prints(reject, { [stored]: { body: { status: "rejected", decidedAt: text("time"), reviewerId: `${text("reviewer")}\nnext` } } }, 0, [`(candidate c1 already rejected on ${shown("time")} by ${shown("reviewer")}\\u{0a}next)`]);
  }, 70_000);

  test("a promotion to memory", async () => {
    await prints(memory, { "POST /PromoteMemoryCandidate": { body: { memoryId: text("memory"), reviewerId: text("reviewer") } } }, 0, [
      `✅ Wrote Memory ${shown("memory")} (durability=persistent)`, `✅ Candidate c1 marked promoted → memory, reviewer=${shown("reviewer")}`,
    ]);
    await prints(memory, { "POST /PromoteMemoryCandidate": error }, 1, [`Error: ${shown("no")}`]);
  }, 70_000);

  test("the scope tags of a candidate and of its sources", async () => {
    await prints(soul, { [stored]: { body: { ...pending, sourceMemoryIds: ["m1"] } }, "GET /Memory/m1": { body: { tags: [`adk:a:${text("x")}`, "adk:a:y"] } } }, 1, [
      `Error: candidate c1 — ADK-sourced candidate spans multiple scope tags (adk:a:${shown("x")}, adk:a:y); refusing to promote — a merged cross-user claim would leak across users`,
    ]);
    const output = await prints(soul, { [stored]: { body: { ...pending, scopeTag: `adk:a:${text("x")}` } } }, 1, []);
    expect(output).toContain(`Error: candidate c1 is ADK-sourced (scope tag adk:a:${shown("x")});`);
  }, 70_000);

  test("the Soul entry, and a refused read", async () => {
    const put = `PUT /Soul/${encodeURIComponent(`${text("agent")}-k`)}`;
    const token = { FLAIR_TOKEN: "t", FLAIR_URL: await fronts.front(url) };
    await prints(soul, { [stored]: { body: pending } }, 0, [`✅ Wrote Soul ${soulId} (key=k)`], token);
    await prints(soul, { [stored]: { body: pending }, [put]: error }, 1, [`Error writing Soul: ${shown("no")}`], token);
    await prints(soul, { [stored]: { body: pending }, "PATCH /MemoryCandidate/c1": failure }, 1, [`The Soul entry ${soulId} was written and stays.`], token);
    await prints(reject, { [stored]: failure }, 1, [`Error: HTTP 500: ${refused("no")}`]);
  }, 130_000);
});

test("rem nightly run-once", async () => {
  const reads = { [`GET /Memory?agentId=${AGENT_ID}`]: { body: [] }, [`GET /Soul?agentId=${AGENT_ID}`]: { body: [] } };
  await prints(["nightly", "run-once", ...AGENT], { ...reads, [`GET /Memory?agentId=${AGENT_ID}`]: { status: 500, raw: text("no") } }, 1, [
    `Memories:   unknown (HTTP 500: ${refused("no")})`, `  - memory-count: HTTP 500: ${refused("no")}`,
  ]);
  await prints(["nightly", "run-once", ...AGENT], {
    ...reads,
    "POST /MemoryDedupStats": { body: { clusterCount: null, largestClusterSize: null, totalMemoriesInClusters: null, computedAt: "t", embeddingSpace: { state: text("mixed"), reason: null } } },
  }, 1, [`Dedup:      not computed — embedding space ${shown("mixed")} (no new counts were written)`]);
}, 70_000);

describe("rem restore", () => {
  const snapshots = () => join(home, ".flair", "snapshots", AGENT_ID);
  const restore = (date: string, ...flags: string[]) => ["restore", date, ...AGENT, ...flags];

  test("--apply: the ids and errors of its result", async () => {
    const rows = (...names: string[]) => names.map((name) => ({ id: text(name), agentId: AGENT_ID, content: "c", key: "k", value: "v" }));
    await snapshot("2026-01-01", rows("held", "again", "bad"), rows("soul"));
    const path = (table: string, name: string) => `/${table}/${encodeURIComponent(text(name))}`;
    await prints(restore("2026-01-01", "--apply", "--admin-pass-file", passFile), {
      [`GET /Memory?agentId=${AGENT_ID}`]: { body: rows("held") }, [`GET /Soul?agentId=${AGENT_ID}`]: { body: rows("soul") },
      [`GET /AdminMemoryCandidates/${AGENT_ID}?limit=500`]: { body: { candidates: [{ id: text("candidate") }], hasMore: false } },
      [`DELETE ${path("Memory", "held")}`]: { hang: true }, [`DELETE ${path("Soul", "soul")}`]: { hang: true }, [`DELETE ${path("MemoryCandidate", "candidate")}`]: { hang: true },
      [`PUT ${path("Memory", "again")}`]: [{ status: 503, body: { error: "memory_provider_timeout" } }, {}],
      [`PUT ${path("Memory", "bad")}`]: failure,
    }, 3, [
      `    - memory ${shown("held")}: present in the verification read; an id-only check cannot tell whether this restore wrote the row or it was already present, so its state is unverified`,
      `    - soul ${shown("soul")}: present in the verification read; an id-only check cannot tell whether this restore wrote the row or it was already present, so its state is unverified`,
      `  Retried:      1 memories (${shown("again")})`,
      `    - MemoryCandidate ${shown("candidate")}: verification does not read candidates back; its state is unverified`,
      `    - not written again after an unknown write to the same table and record id: ${shown("held")}, ${shown("soul")} (a late write could still change the row)`,
      `    - put-memory ${shown("bad")}: HTTP 500: ${refused("no")}`,
    ], { FLAIR_URL: await fronts.front(url) });
  }, 60_000);

  test("the entry names of an archive", async () => {
    const files = tempDir("flair-3597-tar-");
    writeFileSync(join(files, text("entry")), "");
    mkdirSync(snapshots(), { recursive: true });
    await createTar({ gzip: true, cwd: files, file: join(snapshots(), "2026-02-01.tar.gz") }, [text("entry")]);
    await createTar({ gzip: true, cwd: files, file: join(snapshots(), "2026-03-01.tar.gz"), preservePaths: true }, [join(files, text("entry"))]);
    await prints(restore("2026-02-01", "--dry-run"), {}, 0, [`  ${shown("entry")}  (0 B)`]);
    await prints(restore("2026-02-01"), {}, 0, [`     ${shown("entry")}  (0 B)`]);
    const output = await prints(restore("2026-03-01"), {}, 1, ["Nothing was extracted and the target directory was left as-is."]);
    expect(output).toContain(shown("entry"));
  }, 100_000);
});

test("an error message of the CLI itself keeps its line feeds", async () => {
  const closed = await serve();
  const nowhere = urlOf(closed);
  await new Promise((resolve) => closed.close(resolve));
  const hint = "  Start it with `flair start`, or point this command at the right instance with FLAIR_URL=http://127.0.0.1:<port> (or --url on commands that accept it).";
  for (const args of [["light", ...AGENT], ["rapid", ...AGENT], ["rapid", "--prompt-only", ...AGENT], ["restorative", ...AGENT], ["promote", "c1", "--rationale", "r", "--to", "memory"], ["reject", "c1", "--reason", "r"]]) {
    await prints(args, {}, 1, [`Error: Cannot reach the Flair instance at ${nowhere} — the connection failed (no HTTP response).`, hint], { FLAIR_URL: nowhere });
  }
  await snapshot("2026-04-01", [], []);
  await prints(["restore", "2026-04-01", ...AGENT, "--apply", "--dry-run"], {}, 1, [
    `    - fetch-current: Cannot reach the Flair instance at ${nowhere} — the connection failed (no HTTP response).`, hint,
  ], { FLAIR_URL: nowhere });
  const closing = await serve();
  await prints(["nightly", "run-once", ...AGENT], { [`GET /Memory?agentId=${AGENT_ID}`]: { body: [], thenClose: true } }, 1, [
    `Souls:      unknown (Cannot reach the Flair instance at ${urlOf(closing)} — the connection failed (no HTTP response).`, `${hint})`,
    `  - soul-count: Cannot reach the Flair instance at ${urlOf(closing)} — the connection failed (no HTTP response).`, hint,
  ], { FLAIR_URL: urlOf(closing) });
}, 260_000);
