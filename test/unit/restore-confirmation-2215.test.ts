import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const commandPath = join(import.meta.dirname, "../../src/commands/restore.ts");
const commanderPath = join(import.meta.dirname, "../../node_modules/commander/index.js");
const archive = {
  version: 1,
  agents: [{ id: "flint", name: "flint" }, { id: "kern", name: "kern" }],
  souls: [{ id: "flint:soul", agentId: "flint", key: "role", value: "a" }, { id: "kern:soul", agentId: "kern", key: "role", value: "b" }],
  memories: [{ id: "m/1?#%", agentId: "flint", content: "a note" }, { id: "m2", agentId: "kern", content: "another note" }],
};
const memoryPath = "/Memory/m%2F1%3F%23%25";
/** `after`: how many matching requests get the normal answer first; an Agent is read before the first write too (flair#2703). */
type Fault = { method: string; path: string; status?: number; body?: unknown; error?: string; raw?: string; after?: number };

async function run(faults: Fault[] = [], backup: unknown = archive, flags: string[] = [], extraEnv: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "restore-2215-"));
  try {
    const bytes = Buffer.from(JSON.stringify(backup));
    writeFileSync(join(dir, "archive.json"), bytes);
    // The detached digest flair backup publishes beside the archive (#2664).
    writeFileSync(join(dir, "archive.json.sha256"), `${createHash("sha256").update(bytes).digest("hex")}  archive.json\n`);
    writeFileSync(join(dir, "driver.ts"), `
      import { Command } from ${JSON.stringify(commanderPath)};
      import { bindCli, register } from ${JSON.stringify(commandPath)};
      import { writeFileSync } from "node:fs";
      const archive = ${JSON.stringify(archive)};
      const faults = ${JSON.stringify(faults)};
      const calls = [];
      const rows = new Map(Object.entries({ Agent: archive.agents, Soul: archive.souls, Memory: archive.memories })
        .flatMap(([name, records]) => records.map(row => [name + "/" + row.id, name === "Agent" ? { ...row, displayName: "before" } : row])));
      const saveRows = () => writeFileSync(${JSON.stringify(join(dir, "rows.json"))}, JSON.stringify([...rows]));
      saveRows();
      globalThis.fetch = async (url, options = {}) => {
        const path = new URL(String(url)).pathname;
        const method = options.method ?? "GET";
        calls.push({ method, path, auth: new Headers(options.headers).get("authorization"), body: options.body });
        writeFileSync(${JSON.stringify(join(dir, "calls.json"))}, JSON.stringify(calls));
        const fault = faults.find(f => f.path === path && f.method === method
          && calls.filter(call => call.path === path && call.method === method).length > (f.after ?? 0));
        if (fault?.error) throw new Error(fault.error);
        if (fault) return new Response(fault.raw ?? JSON.stringify("body" in fault ? fault.body : { error: "fixture failure" }), { status: fault.status ?? 200 });
        // The replace preflight lists MemoryCandidates before deletion only
        // when some value did not match a Memory.
        if (method === "GET" && path === "/Memory") {
          const agentId = new URL(String(url)).searchParams.get("agentId");
          return Response.json(archive.memories.filter(row => row.agentId === agentId));
        }
        if (method === "GET" && path.startsWith("/AdminMemoryCandidates/")) {
          return Response.json({ candidates: [], hasMore: false });
        }
        if (path === "/AgentAdminMutation") {
          const command = JSON.parse(options.body);
          if (command.op === "prepare") return Response.json({ ...command, protocol: 1, mode: null, version: null });
          rows.set("Agent/" + command.id, command.agent);
          saveRows();
          return Response.json({ op: command.op, effect: "inserted" });
        }
        const [_, name, id] = path.split("/");
        const key = name + "/" + decodeURIComponent(id);
        if (method === "DELETE") rows.delete(key);
        if (method === "PUT") rows.set(key, JSON.parse(options.body));
        saveRows();
        if (method !== "GET") return new Response(null, { status: 204 });
        return rows.has(key) ? Response.json(rows.get(key)) : new Response(null, { status: 404 });
      };
      bindCli({
        // flair#3232: an https instance with its ops endpoint on the same host, the remote shape the guard sends --admin-pass to.
        credentialOpsUrl: () => "https://restore.invalid:9925",
        resolveHttpPort: () => { throw new Error("unexpected port lookup"); },
      });
      const program = new Command();
      register(program);
      await program.parseAsync(["restore", ${JSON.stringify(join(dir, "archive.json"))}, "--url", "https://restore.invalid", "--admin-pass", "fixture", ...${JSON.stringify(flags)}], { from: "user" });
    `);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(FLAIR_|HARPER_|HDB_|FABRIC_)/.test(key)));
    const child = Bun.spawn([process.execPath, join(dir, "driver.ts")], {
      env: { ...env, ...extraEnv, HOME: dir, USERPROFILE: dir }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    let calls: Array<{ method: string; path: string; auth: string; body: string }> = [];
    try { calls = JSON.parse(readFileSync(join(dir, "calls.json"), "utf8")); } catch {}
    const rows = new Map<string, unknown>(JSON.parse(readFileSync(join(dir, "rows.json"), "utf8")));
    return { stdout, stderr, exitCode, calls, rows };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function refused(result: Awaited<ReturnType<typeof run>>, ...names: string[]) {
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).not.toContain("Restore complete");
  for (const name of names) expect(result.stderr).toContain(name);
}

describe("restore confirms archived IDs (#2215)", () => {
  test("one Memory PUT failure names its ID even when a pre-existing row reads back", async () => {
    refused(await run([{ method: "PUT", path: memoryPath, status: 500 }]), "m/1?#%", "flint", "PUT", "500");
  });

  test("reports partial failures across agents, souls and memories and verifies every ID", async () => {
    const result = await run([
      { method: "PUT", path: "/Agent/flint", error: "connection lost" },
      { method: "PUT", path: "/Soul/kern%3Asoul", status: 403 },
      { method: "PUT", path: "/Memory/m2", status: 500 },
      { method: "GET", path: memoryPath, status: 404 },
    ]);
    refused(result, "flint", "unavailable", "kern:soul", "403", "m2", "500", "m/1?#%", "404");
    expect(result.calls.filter(call => call.method === "PUT")).toHaveLength(6);
    // The two reads of each Agent before its write, and the per-record
    // verification reads: four, since a failed Agent write and a refused Soul write are not read back.
    expect(result.calls.filter(call => call.method === "GET" && /^\/(Agent|Soul|Memory)\/.+/.test(call.path))).toHaveLength(8);
  });

  for (const collection of ["agents", "souls", "memories"]) {
    test(`refuses non-array ${collection} before writes`, async () => {
      const result = await run([], { ...archive, [collection]: { length: 0 } });
      refused(result, "not an array");
      expect(result.calls).toEqual([]);
    });
  }

  for (const fault of [
    { status: 404 }, { status: 503 }, { error: "read disconnected" }, { raw: "invalid JSON" },
    { body: null }, { body: [] }, { body: [{ id: "m/1?#%", agentId: "flint" }] },
    { body: { id: "wrong", agentId: "flint" } }, { body: { id: "m/1?#%", agentId: "kern" } },
  ]) {
    test(`refuses unconfirmed Memory read: ${JSON.stringify(fault)}`, async () => {
      refused(await run([{ method: "GET", path: memoryPath, ...fault }]), "m/1?#%", "flint", "verification failed");
    });
  }

  for (const path of ["/Agent/kern", "/Soul/kern%3Asoul"]) {
    test(`verifies ${path}`, async () => {
      refused(await run([{ method: "GET", path, status: 404, after: path.startsWith("/Agent") ? 2 : 0 }]), "kern", "404", "verification failed");
    });
  }

  test("all-good merge confirms every ID with Basic auth, after souls precede memories", async () => {
    const result = await run();
    expect(result.exitCode).toBe(0);
    expect(result.stderr.replace(/^Notice: this command sends the admin credential given with --admin-pass to https:\/\/restore\.invalid[^\n]*\n/gm, "")).toBe("");
    expect(result.stdout).toContain("Restore complete");
    expect(result.calls.map(call => call.method)).toEqual(["GET", "GET", "GET", "GET", "PUT", "GET", "PUT", ...Array(4).fill("PUT"), ...Array(6).fill("GET")]);
    const written = ["/Agent/flint", "/Agent/kern", "/Soul/flint%3Asoul", "/Soul/kern%3Asoul", memoryPath, "/Memory/m2"];
    expect(result.calls.map(call => call.path)).toEqual(["/Agent/flint", "/Agent/kern", "/Memory", "/Agent/flint", "/Agent/flint", "/Agent/kern", "/Agent/kern", ...written.slice(2), ...written]);
    expect(result.calls.every(call => call.auth === `Basic ${Buffer.from("admin:fixture").toString("base64")}`)).toBe(true);
    expect(JSON.parse(result.calls.find(call => call.method === "PUT" && call.path === memoryPath)!.body)).toEqual(archive.memories[0]);
  });

  test("replace restores an earlier deleted Soul row after a later Soul deletion fails", async () => {
    const result = await run([{ method: "DELETE", path: "/Soul/kern%3Asoul", status: 500 }], archive, ["--replace"]);
    expect(result.rows.get("Soul/flint:soul")).toEqual(archive.souls[0]);
    refused(result, "kern:soul", "kern", "DELETE", "500");
    expect(result.calls.filter(call => call.method === "DELETE").slice(0, 4).map(({ method, path }) => ({ method, path }))).toEqual([
      { method: "DELETE", path: memoryPath },
      { method: "DELETE", path: "/Memory/m2" },
      { method: "DELETE", path: "/Soul/flint%3Asoul" },
      { method: "DELETE", path: "/Soul/kern%3Asoul" },
    ]);
    expect(result.calls.filter(call => call.method === "DELETE")).toHaveLength(4);
    expect(result.calls.filter(call => call.method === "PUT")).toHaveLength(6);
    // The six per-record verification reads, plus the two reads of each
    // archived Agent before its write (flair#2084, flair#2703); the listing reads are not per-record.
    expect(result.calls.filter(call => call.method === "GET" && /^\/(Agent|Soul|Memory)\/.+/.test(call.path))).toHaveLength(10);
  });

  for (const method of ["DELETE", "PUT", "GET"]) {
    for (const kind of ["response", "throw"]) {
      test(`${method} ${kind} diagnostics omit server secrets`, async () => {
        const secret = "RESTORE_SECRET_SENTINEL_2221";
        const fault = kind === "response" ? { status: 503, raw: secret } : { error: secret };
        const result = await run([{ method, path: memoryPath, ...fault }], archive, ["--replace"]);
        expect(result.stdout).not.toContain(secret);
        expect(result.stderr).not.toContain(secret);
        refused(result, "m/1?#%", "flint", method, kind === "response" ? "503" : method === "PUT" ? "no answer" : "unavailable");
      });
    }
  }

  test("verification JSON errors omit response secrets and retain HTTP status", async () => {
    const secret = "RESTORE_SECRET_SENTINEL_2221";
    const result = await run([{ method: "GET", path: memoryPath, raw: secret }]);
    refused(result, "m/1?#%", "flint", "GET", "200");
    expect(result.stdout).not.toContain(secret);
    expect(result.stderr).not.toContain(secret);
  });

  test("replace accepts already-absent rows then verifies all restored IDs", async () => {
    const result = await run([{ method: "DELETE", path: memoryPath, status: 404 }], archive, ["--replace"]);
    expect(result.exitCode).toBe(0);
    expect(result.calls.filter(call => call.method === "DELETE")).toHaveLength(4);
    // The six per-record verification reads, plus the two reads of each
    // archived Agent before its write (flair#2084, flair#2703); the listing reads are not per-record.
    expect(result.calls.filter(call => call.method === "GET" && /^\/(Agent|Soul|Memory)\/.+/.test(call.path))).toHaveLength(10);
  });

  // flair#2084: the replace preflight classifies the live row only when the
  // read answered this Agent's row object; any other answer except a 404 stops
  // it before a delete. The fault is on the second archived Agent.
  for (const [name, fault] of [
    ["restore-replace:reject-empty-live-agent", { raw: "" }],
    ["restore-replace:reject-wrong-live-id", { body: { id: "flint", name: "flint" } }],
    // A failed read stops it too, even when its body is this Agent's row; only 404 continues.
    ["restore-replace:reject-failed-live-read", { status: 503, body: { id: "kern", name: "kern" } }],
    ["restore-replace:reject-thrown-live-read", { error: "read disconnected" }],
  ] as const) {
    test(name, async () => {
      const result = await run([{ method: "GET", path: "/Agent/kern", ...fault }], archive, ["--replace"]);
      expect(result.exitCode).toBe(1);
      refused(result, "Agent kern", "the replace stopped before any delete");
      expect(result.calls.filter(call => call.method === "DELETE" || call.method === "PUT")).toEqual([]);
      expect(result.calls.filter(call => call.method === "GET" && call.path === "/Agent/flint")).toHaveLength(1);
    });
  }

  // A failed live-row read is reported by its HTTP status, or as unavailable;
  // the server's text and the exception's message are not printed, with
  // FLAIR_DEBUG set or not, and nothing is deleted or written.
  const LIVE_READ_SENTINEL = "LIVE_AGENT_READ_SENTINEL_2084";
  for (const [name, fault, answer] of [
    ["plain-503", { status: 503, raw: LIVE_READ_SENTINEL }, "HTTP 503"],
    ["json-503", { status: 503, body: { error: LIVE_READ_SENTINEL, message: LIVE_READ_SENTINEL } }, "HTTP 503"],
    ["malformed-200", { raw: `{"id":"kern","note":"${LIVE_READ_SENTINEL}` }, "unavailable"],
    ["thrown", { error: LIVE_READ_SENTINEL }, "unavailable"],
  ] as const) {
    for (const debug of [false, true]) {
      test(`restore-replace:live-read-${name}-omits-server-text${debug ? "-debug" : ""}`, async () => {
        const result = await run([{ method: "GET", path: "/Agent/kern", ...fault }], archive, ["--replace"], debug ? { FLAIR_DEBUG: "1" } : {});
        expect(result.stdout).not.toContain(LIVE_READ_SENTINEL);
        expect(result.stderr).not.toContain(LIVE_READ_SENTINEL);
        refused(result, "Agent kern", `GET of the live row failed (${answer})`, "the replace stopped before any delete");
        expect(result.calls.filter(call => call.method === "DELETE" || call.method === "PUT")).toEqual([]);
      });
    }
  }

  // A live row whose stored kind may not act stops the replace, dry run
  // included, with its principal-policy code and no delete or write.
  for (const flags of [["--replace"], ["--replace", "--dry-run"]]) {
    for (const [kind, code] of [["surface", "surface_principal_dormant"], ["service", "principal_policy_invalid"]] as const) {
      test(`restore-replace:reject-live-${kind}-kind ${flags.join(" ")}`, async () => {
        const result = await run([{ method: "GET", path: "/Agent/kern", body: { id: "kern", name: "kern", kind } }], archive, flags);
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain(`Agent kern (agent kern): the live row's stored kind may not act (${code})`);
        expect(result.stdout).not.toContain("Dry run complete");
        expect(result.calls.filter(call => call.method === "DELETE" || call.method === "PUT")).toEqual([]);
      });
    }
  }

  // A 404 live-row read continues: the deletes are sent, and the Agent is created (flair#2703).
  test("restore-replace:continue-on-missing-live-agent", async () => {
    const result = await run([{ method: "GET", path: "/Agent/kern", status: 404 }], archive, ["--replace"]);
    expect(result.stderr).not.toContain("the replace stopped before any delete");
    expect(result.calls.filter(call => call.method === "DELETE")).toHaveLength(4);
    expect(result.calls.filter(call => call.method === "PUT" && call.path.startsWith("/Agent/")).map(call => call.path)).toEqual(["/Agent/flint"]);
    expect(result.calls.filter(call => call.path === "/AgentAdminMutation").map(call => JSON.parse(call.body))).toEqual([
      { op: "prepare", id: "restore", for: "restoreAgent" },
      { op: "restoreAgent", id: "kern", agent: archive.agents[1], sourceInstanceId: null },
    ]);
  });

  // An archived Agent kind other than absent, "agent" or "human" is refused in
  // each mode before the command action sends any request.
  for (const flags of [[], ["--replace"], ["--dry-run"], ["--replace", "--dry-run"]]) {
    test(`restore:reject-archived-kind ${flags.join(" ") || "merge"}`, async () => {
      const backup = { ...archive, agents: [archive.agents[0], { ...archive.agents[1], kind: "surface" }] };
      const result = await run([], backup, flags);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('Agent kern (agent kern): invalid_agent_kind: the supplied Agent kind "surface"');
      expect(result.stderr).toContain("a corrected archive with a matching digest or a fresh approval");
      expect(result.calls).toEqual([]);
    });
  }

  test("a merge dry run only reads the archived Agents and the skills here", async () => {
    const result = await run([], archive, ["--dry-run"]);
    expect(result.exitCode).toBe(0);
    expect(result.calls.map(({ method, path }) => `${method} ${path}`)).toEqual(["GET /Agent/flint", "GET /Agent/kern", "GET /Memory"]);
    expect(result.stdout).not.toContain("Restore complete");
  });

  test("invalid archived row names its position and sends no requests", async () => {
    const result = await run([], { ...archive, memories: [null] });
    // The archive is refused by the restore-archive parser (#2664), which
    // names the row's position, why it is refused, and its JSON Pointer.
    refused(result, "Memory row 0", "the row is not a JSON object", "invalid-row at /memories/0");
    expect(result.calls).toEqual([]);
  });
});
