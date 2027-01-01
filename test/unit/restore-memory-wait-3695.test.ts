/**
 * restore-memory-wait-3695.test.ts — flair#3695: `flair restore` waits 60 s for
 * a Memory write, and repeats one that the server refused with
 * `503 memory_provider_timeout`, since that answer wrote nothing.
 *
 * The command runs in a child process against a fake server in memory.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MEMORY_PROVIDER_RETRY_DELAY_MS } from "../../src/lib/memory-provider-timeout.js";

const commandPath = join(import.meta.dirname, "../../src/commands/restore.ts");
const commanderPath = join(import.meta.dirname, "../../node_modules/commander/index.js");
const ORIGIN = "https://restore.invalid";

/** One request the fake server saw: when it was sent and answered, and the bound its signal got. */
type Call = { method: string; path: string; at: number; sentAt: number; answeredAt?: number; timeoutMs?: number };
/** What the fake server answers to one request, named as "PUT /Memory/m1". */
type Answer = { on: string; status?: number; body?: unknown; error?: string; delayMs?: number };

const agent = { id: "agent-a", name: "agent-a" };
const soul = { id: "s1", agentId: "agent-a", key: "style", value: "v", createdAt: "2025-05-01T00:00:00.000Z" };
const memory = (id: string, extra: Record<string, unknown> = {}) => ({ id, agentId: agent.id, content: `note ${id}`, createdAt: "2025-05-01T00:00:00.000Z", ...extra });

/** Drive `flair restore` with the archived rows held by a fake server in memory. */
async function restore(archive: Record<string, unknown>, answers: Answer[] = [], flags: string[] = [], spawnTimeoutMs = 30_000, live?: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "restore-3695-"));
  try {
    const bytes = Buffer.from(JSON.stringify(archive));
    writeFileSync(join(dir, "archive.json"), bytes);
    writeFileSync(join(dir, "archive.json.sha256"), `${createHash("sha256").update(bytes).digest("hex")}  archive.json\n`);
    writeFileSync(join(dir, "driver.ts"), `
      import { Command } from ${JSON.stringify(commanderPath)};
      import { bindCli, register } from ${JSON.stringify(commandPath)};
      import { writeFileSync } from "node:fs";
      const archive = ${JSON.stringify(archive)};
      const live = ${JSON.stringify(live ?? null)};
      const answers = ${JSON.stringify(answers)};
      const calls = [];
      const realTimeout = AbortSignal.timeout.bind(AbortSignal);
      let pending;
      AbortSignal.timeout = (ms) => { pending = { ms, at: Date.now() }; return realTimeout(ms); };
      const rows = new Map(Object.entries({ Agent: (live ?? archive).agents ?? [], Soul: (live ?? archive).souls ?? [], Memory: (live ?? archive).memories ?? [] })
        .flatMap(([name, records]) => records.map(row => [name + "/" + row.id, row])));
      const save = () => writeFileSync(${JSON.stringify(join(dir, "calls.json"))}, JSON.stringify(calls));
      save();
      const serve = async (url, options = {}) => {
        const path = new URL(String(url)).pathname;
        const method = options.method ?? "GET";
        const answer = answers.findIndex((item) => item.on === method + " " + path);
        if (answer >= 0) {
          const [item] = answers.splice(answer, 1);
          if (item.delayMs) {
            await new Promise((resolve, reject) => {
              const timer = setTimeout(resolve, item.delayMs);
              options.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); });
            });
          }
          if (item.error) throw new Error(String(item.error));
          const status = item.status ?? 200;
          if (method === "PUT" && status < 300) rows.set(path.slice(1), JSON.parse(options.body));
          return new Response(item.body === undefined ? null : JSON.stringify(item.body), { status });
        }
        if (method === "GET" && path === "/Memory") return Response.json([]);
        if (method === "GET" && path.startsWith("/AdminMemoryCandidates/")) return Response.json({ candidates: [], hasMore: false });
        const key = path.slice(1);
        if (method === "DELETE") rows.delete(key);
        if (method === "PUT") rows.set(key, JSON.parse(options.body));
        if (method !== "GET") return new Response(null, { status: 204 });
        return rows.has(key) ? Response.json(rows.get(key)) : new Response(null, { status: 404 });
      };
      globalThis.fetch = async (url, options = {}) => {
        const entry = {
          method: options.method ?? "GET", path: new URL(String(url)).pathname,
          at: Date.now(), sentAt: pending?.at ?? Date.now(), timeoutMs: pending?.ms, answeredAt: undefined,
        };
        pending = undefined;
        calls.push(entry);
        save();
        try { return await serve(url, options); } finally { entry.answeredAt = Date.now(); save(); }
      };
      bindCli({
        credentialOpsUrl: () => "${ORIGIN}:1",
        resolveHttpPort: () => { throw new Error("unexpected port lookup"); },
      });
      const program = new Command();
      register(program);
      await program.parseAsync(["restore", ${JSON.stringify(join(dir, "archive.json"))}, "--url", "${ORIGIN}", "--admin-pass", "fixture", ...${JSON.stringify(flags)}], { from: "user" });
    `);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(FLAIR_|HARPER_|HDB_|FABRIC_)/.test(key)));
    const child = Bun.spawn([process.execPath, join(dir, "driver.ts")], {
      env: { ...env, HOME: dir, USERPROFILE: dir }, stdout: "pipe", stderr: "pipe", timeout: spawnTimeoutMs,
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    let calls: Call[] = [];
    try { calls = JSON.parse(readFileSync(join(dir, "calls.json"), "utf8")); } catch {}
    const puts = (id: string) => calls.filter((call) => call.method === "PUT" && call.path === `/Memory/${id}`).length;
    return { stdout, stderr, exitCode, calls, puts };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const single = (answers: Answer[] = [], flags: string[] = [], timeoutMs?: number) =>
  restore({ version: 1, agents: [agent], souls: [], memories: [memory("m1")] }, answers, flags, timeoutMs);

/** The `AbortSignal.timeout` bound of every request the fake server saw, in order. */
const bounds = (calls: Call[], method: string, path: string) =>
  calls.filter((call) => call.method === method && call.path === path).map((call) => call.timeoutMs);

const memoryPuts = (calls: Call[]) => calls.filter((call) => call.method === "PUT" && call.path === "/Memory/m1");

describe("the bound of each restore request (#3695)", () => {
  test("a Memory write waits 60 s; its DELETE, the Agent and Soul writes and the read-back wait 10 s", async () => {
    const result = await restore(
      { version: 1, agents: [agent], souls: [soul], memories: [memory("m1")] },
      [],
      ["--replace"],
      30_000,
      { agents: [{ ...agent, name: "agent-old" }] },
    );
    expect(result.exitCode).toBe(0);
    expect(memoryPuts(result.calls).map((call) => call.timeoutMs)).toEqual([60_000]);
    expect(bounds(result.calls, "DELETE", "/Memory/m1")).toEqual([10_000]);
    expect(bounds(result.calls, "DELETE", "/Soul/s1")).toEqual([10_000]);
    expect(bounds(result.calls, "PUT", "/Agent/agent-a")).toEqual([10_000]);
    expect(bounds(result.calls, "PUT", "/Soul/s1")).toEqual([10_000]);
    expect(bounds(result.calls, "GET", "/Memory/m1").length).toBeGreaterThan(0);
    for (const bound of bounds(result.calls, "GET", "/Memory/m1")) expect(bound).toBe(10_000);
  }, 20_000);
});

describe("a Memory write that the server answers slowly (#3695)", () => {
  test("is restored when the answer comes after 11 s", async () => {
    const result = await single([{ on: "PUT /Memory/m1", status: 204, delayMs: 11_000 }]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Restore complete");
    expect(result.puts("m1")).toBe(1);
  }, 40_000);
});

describe("a Memory write refused with 503 memory_provider_timeout (#3695)", () => {
  test("is sent once more, and the restore succeeds", async () => {
    const result = await single([{ on: "PUT /Memory/m1", status: 503, body: { error: "memory_provider_timeout" } }]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Restore complete");
    expect(result.puts("m1")).toBe(2);
    const [first, second] = memoryPuts(result.calls);
    expect([first.timeoutMs, second.timeoutMs]).toEqual([60_000, 60_000]);
    expect(second.sentAt - first.answeredAt!).toBeGreaterThanOrEqual(MEMORY_PROVIDER_RETRY_DELAY_MS - 50);
  }, 20_000);

  test("fails when the second answer is the same", async () => {
    const result = await single([
      { on: "PUT /Memory/m1", status: 503, body: { error: "memory_provider_timeout" } },
      { on: "PUT /Memory/m1", status: 503, body: { error: "memory_provider_timeout" } },
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).not.toContain("Restore complete");
    expect(result.puts("m1")).toBe(2);
    expect(result.stderr).toContain("m1");
  }, 20_000);
});

describe("a Memory write with another answer (#3695)", () => {
  test("a 500 with the same error is not sent again", async () => {
    const result = await single([{ on: "PUT /Memory/m1", status: 500, body: { error: "memory_provider_timeout" } }]);
    expect(result.exitCode).toBe(1);
    expect(result.puts("m1")).toBe(1);
  }, 20_000);

  test("a 503 with another error is not sent again", async () => {
    const result = await single([{ on: "PUT /Memory/m1", status: 503, body: { error: "another_refusal" } }]);
    expect(result.exitCode).toBe(1);
    expect(result.puts("m1")).toBe(1);
  }, 20_000);

  test("no answer is not sent again, and says that the outcome is not known", async () => {
    const result = await single([{ on: "PUT /Memory/m1", error: "connection closed" }]);
    expect(result.exitCode).toBe(1);
    expect(result.puts("m1")).toBe(1);
    expect(result.stderr).toContain("m1");
    expect(result.stderr).toContain("no answer");
    expect(result.stderr).toContain("not known");
    expect(result.stderr).toContain("run the restore again");
  }, 20_000);
});

describe("a Memory write-back after a failed DELETE in replace mode (#3695)", () => {
  test("is sent once more after one 503 memory_provider_timeout", async () => {
    const result = await single([
      { on: "DELETE /Memory/m1", error: "connection closed" },
      { on: "PUT /Memory/m1", status: 503, body: { error: "memory_provider_timeout" } },
    ], ["--replace"]);
    expect(result.exitCode).toBe(1);
    expect(result.puts("m1")).toBe(2);
    expect(memoryPuts(result.calls).map((call) => call.timeoutMs)).toEqual([60_000, 60_000]);
    expect(result.stderr).not.toContain("could not be restored after a later DELETE failed");
    expect(result.stderr).not.toContain("not known");
  }, 20_000);

  test("says that the outcome is not known when it gets no answer", async () => {
    const result = await single([
      { on: "DELETE /Memory/m1", error: "connection closed" },
      { on: "PUT /Memory/m1", error: "connection closed" },
    ], ["--replace"]);
    expect(result.exitCode).toBe(1);
    expect(result.puts("m1")).toBe(1);
    expect(result.stderr).toContain("no answer");
    expect(result.stderr).toContain("not known");
    expect(result.stderr).toContain("run the restore again");
  }, 20_000);
});
