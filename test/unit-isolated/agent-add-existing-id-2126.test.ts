/**
 * flair#2126 — `flair agent add` on an id that already exists must not print
 * `registered` while the stored public key stays unchanged.
 *
 * Isolated because it drives the process-global commander `program` and stands
 * up an HTTP server in place of the operations API. Harper 5.2.8 is simulated
 * here: an insert for an existing id returns OK and leaves the row alone.
 */

import { describe, test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { chmodSync, fstatSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import nacl from "tweetnacl";
import { runCli } from "../../src/cli.js";
import { setAgentKeyFileTestHooks } from "../../src/lib/agent-key-file.js";
import { forgetCommandInstanceGuards } from "../../src/lib/guarded-instance-fetch.js";
import { startHarperShapedFront } from "../helpers/harper-shaped-instance.ts";
import { ensureCliBuild, spawnCli } from "../helpers/build-cli-once.ts";

interface AgentRow {
  id: string;
  name: string;
  publicKey: string;
}

interface OpsBody {
  operation?: string;
  table?: string;
  search_value?: string;
  ids?: string[];
  records?: Array<{ id?: string; name?: string; publicKey?: string }>;
}

let tmpHome: string;
let keysDir: string;
let server: Server;
let baseUrl: string;
let table: Map<string, AgentRow>;
let ops: string[];
/** When set, an insert returns OK but stores this public key instead of the one sent. */
let storePublicKey: string | null;
/** When set, an insert returns OK and stores nothing. */
let skipInsert: boolean;
/** When set, stored once the first Agent search has selected its answer and before that answer is sent: a row that appears between agent add's lookup and its insert. */
let rowAfterLookup: (AgentRow & { kind?: string }) | null;
/**
 * How Agent searches answer.
 * `table`: the stored row, or `[]` when that id is absent.
 * `empty-body`, `unreadable`, `malformed`, and `unexpected-id`: that response on every search.
 * `row-without-key`, `row-missing-name`, and `row-non-string-name`: `[]` on the first search, then the named row on the second.
 */
let searchMode:
  | "table"
  | "empty-body"
  | "unreadable"
  | "malformed"
  | "unexpected-id"
  | "row-without-key"
  | "row-missing-name"
  | "row-non-string-name";

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

beforeEach(async () => {
  tmpHome = mkdtempSync(join(tmpdir(), "flair-2126-"));
  keysDir = join(tmpHome, "keys");
  table = new Map();
  ops = [];
  storePublicKey = null;
  skipInsert = false;
  rowAfterLookup = null;
  searchMode = "table";

  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: OpsBody = {};
      try {
        body = JSON.parse(raw || "{}") as OpsBody;
      } catch {
        return json(res, 400, { error: "bad json" });
      }
      if (body.operation === "search_by_value" && body.table === "Agent") {
        ops.push("search_by_value");
        const searched = String(body.search_value ?? "");
        if (searchMode === "empty-body") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("");
          return;
        }
        if (searchMode === "unreadable") {
          res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "64" });
          res.write("[");
          res.destroy();
          return;
        }
        if (searchMode === "malformed") {
          return json(res, 200, [{ name: "no-id" }]);
        }
        if (searchMode === "unexpected-id") {
          return json(res, 200, [{ id: "someone-else", name: "someone-else", publicKey: "other-key" }]);
        }
        if (searchMode === "row-without-key") {
          const priorSearches = ops.filter((op) => op === "search_by_value").length;
          if (priorSearches === 1) return json(res, 200, []);
          return json(res, 200, [{ id: searched, name: searched }]);
        }
        if (searchMode === "row-missing-name" || searchMode === "row-non-string-name") {
          const priorSearches = ops.filter((op) => op === "search_by_value").length;
          if (priorSearches === 1) return json(res, 200, []);
          const publicKey = table.get(searched)?.publicKey;
          const row =
            searchMode === "row-missing-name"
              ? { id: searched, publicKey }
              : { id: searched, publicKey, name: 12 };
          return json(res, 200, [row]);
        }
        const row = table.get(searched);
        if (rowAfterLookup && !table.has(rowAfterLookup.id)) table.set(rowAfterLookup.id, rowAfterLookup);
        return json(res, 200, row ? [row] : []);
      }
      if (body.operation === "search_by_id" && body.table === "Agent") {
        // flair#2084 — the seed's stored-row read after an unconfirmed insert.
        ops.push("search_by_id");
        const row = table.get(String(body.ids?.[0] ?? ""));
        return json(res, 200, row ? [row] : []);
      }
      if (body.operation === "insert" && body.table === "Agent") {
        ops.push("insert");
        const rec = body.records?.[0];
        const wrote = !skipInsert && rec && typeof rec.id === "string" && typeof rec.publicKey === "string" && !table.has(rec.id);
        if (wrote) {
          table.set(rec.id!, {
            id: rec.id!,
            name: typeof rec.name === "string" ? rec.name : rec.id!,
            publicKey: storePublicKey ?? rec.publicKey!,
          });
        }
        // Harper's insert result: the written id in inserted_hashes, a skipped one in skipped_hashes.
        return json(res, 200, { inserted_hashes: wrote ? [rec!.id] : [], skipped_hashes: wrote ? [] : [rec?.id] });
      }
      if (body.operation === "sql") {
        // flair#2433 — the create path resolves the instance's own id from the
        // Instance table before it inserts the Agent row.
        ops.push("sql");
        return json(res, 200, [{ id: "inst-local-2126" }]);
      }
      ops.push(body.operation ?? "unknown");
      return json(res, 200, { ok: true });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock ops server has no port");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  rmSync(tmpHome, { recursive: true, force: true });
  forgetCommandInstanceGuards();
});

/** Record the chunks written synchronously to one stream, and call any write callback. */
function streamSink(sink: string[]): typeof process.stdout.write {
  return ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    const encoding = typeof rest[0] === "string" ? (rest[0] as BufferEncoding) : "utf8";
    sink.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString(encoding));
    const done = rest.find((arg) => typeof arg === "function") as ((err?: Error | null) => void) | undefined;
    done?.();
    return true;
  }) as typeof process.stdout.write;
}

/**
 * Run `flair agent add <id>` through the CLI's own entry (runCli), whose error
 * handler prints a refusal and exits. The helper records console calls (log
 * and info as stdout, error and warn as stderr), synchronous writes to
 * process.stdout and process.stderr in the order written, and the exit status
 * from an intercepted process.exit. `endpoints` give the instance (default:
 * the mock as --ops-target alone); `env` is set for the run.
 */
async function agentAdd(
  id: string,
  endpoints: string[] = ["--ops-target", baseUrl],
  env: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const line = (sink: string[]) => (...args: unknown[]) => {
    sink.push(args.map((a) => String(a)).join(" ") + "\n");
  };
  const consoleSpies = [
    spyOn(console, "log").mockImplementation(line(stdout)),
    spyOn(console, "info").mockImplementation(line(stdout)),
    spyOn(console, "error").mockImplementation(line(stderr)),
    spyOn(console, "warn").mockImplementation(line(stderr)),
  ];
  const origStdoutWrite = process.stdout.write;
  const origStderrWrite = process.stderr.write;
  process.stdout.write = streamSink(stdout);
  process.stderr.write = streamSink(stderr);
  const origExit = process.exit;
  process.exit = ((code?: number) => {
    throw new Error(`process.exit(${code ?? 0})`);
  }) as typeof process.exit;
  const origArgv = process.argv;
  const priorEnv = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  process.argv = ["node", "flair", "agent", "add", id, ...endpoints, "--admin-pass", "throwaway-admin-pass-not-a-secret", "--keys-dir", keysDir];
  let code = 0;
  try {
    await runCli();
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const match = message.match(/^process\.exit\((\d+)\)$/);
    if (!match) throw err;
    code = Number(match[1]);
  } finally {
    process.exit = origExit;
    process.argv = origArgv;
    for (const [key, value] of Object.entries(priorEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    process.stdout.write = origStdoutWrite;
    process.stderr.write = origStderrWrite;
    for (const spy of consoleSpies) spy.mockRestore();
  }
  return { code, stdout: stdout.join(""), stderr: stderr.join("") };
}

function outputHasRegistered(stdout: string, stderr: string): boolean {
  return stdout.includes("registered") || stderr.includes("registered");
}

describe("flair#2126 — agent add does not claim a registration it did not store", () => {
  test("an existing id is refused, nothing is written, and the message names the remedy", async () => {
    const id = "taken-2126";
    table.set(id, { id, name: id, publicKey: "existing-public-key" });
    mkdirSync(keysDir, { recursive: true });
    const keyPath = join(keysDir, `${id}.key`);
    const prior = randomBytes(32);
    writeFileSync(keyPath, prior);

    const result = await agentAdd(id);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`Agent '${id}'`);
    expect(result.stderr).toContain(`flair agent rotate-key ${id}`);
    expect(result.stderr).toContain(`flair agent remove ${id}`);
    expect(outputHasRegistered(result.stdout, result.stderr)).toBe(false);
    expect(ops).toEqual(["search_by_value"]);
    expect(table.get(id)?.publicKey).toBe("existing-public-key");
    expect(readFileSync(keyPath).equals(prior)).toBe(true);
    expect(existsSync(join(keysDir, `${id}.pub`))).toBe(false);
  });

  test("a new id registers only the public key the read-back returned", async () => {
    const id = "fresh-2126";
    const result = await agentAdd(id);

    expect(result.code).toBe(0);
    expect(ops).toEqual(["search_by_value", "sql", "insert", "search_by_value"]);
    const stored = table.get(id);
    expect(stored).toBeDefined();
    expect(result.stdout).toContain("registered");
    expect(result.stdout).toContain(`Public key:  ${stored!.publicKey}`);
    expect(existsSync(join(keysDir, `${id}.key`))).toBe(true);
    expect(readFileSync(join(keysDir, `${id}.key`)).length).toBe(32);
  });

  test("an insert that is skipped cannot produce a success message", async () => {
    const id = "skipped-2126";
    skipInsert = true;

    // flair#2084: this skipped successful insert requires the stored-row
    // read, and an --ops-target alone gives the guard no HTTP endpoint for it,
    // so the read is refused before it is sent; the CLI's error handler prints
    // the refusal and exits 1, before agent add's read-back or success line.
    const result = await agentAdd(id);

    expect(result.code).toBe(1);
    expect(outputHasRegistered(result.stdout, result.stderr)).toBe(false);
    expect(result.stderr).toBe(
      `agent '${id}' was not confirmed as inserted, so its stored row must be read, and that read was refused before it was sent: ` +
        "this command sends the admin credential for it only through the instance guard, which needs the instance's HTTP endpoint, " +
        "and this command did not resolve one. Re-run with --target <the instance's URL>. The seed was refused. " +
        `The insert may already have landed, so the re-run can find agent '${id}' already present.\n`,
    );
    expect(ops).toEqual(["search_by_value", "sql", "insert"]);
    expect(table.has(id)).toBe(false);
  });

  // The refusal is written just before the CLI exits. Under node, with each
  // synchronous burst of stderr writes held until the next turn of the event
  // loop, it arrives only because the CLI waits for stderr before exiting.
  test("agent-add:refusal-reaches-held-stderr", async () => {
    ensureCliBuild();
    const id = "held-stderr-2084";
    skipInsert = true;
    const preload = join(tmpHome, "hold-stderr.cjs");
    writeFileSync(preload, [
      "const stderr = process.stderr;",
      "const write = stderr.write;",
      "stderr.write = function (...args) {",
      "  if (stderr.writableCorked === 0) { stderr.cork(); setImmediate(() => stderr.uncork()); }",
      "  return write.apply(this, args);",
      "};",
      "",
    ].join("\n"));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(FLAIR_|HARPER_|HDB_|FABRIC_)/.test(key)));
    const child = spawnCli(
      ["agent", "add", id, "--ops-target", baseUrl, "--admin-pass", "throwaway-admin-pass-not-a-secret", "--keys-dir", keysDir],
      { env: { ...env, HOME: tmpHome }, cwd: tmpHome, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, preload },
    );
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
    const code = await new Promise<number | null>((resolve) => child.on("close", (status) => resolve(status)));
    const stdout = Buffer.concat(out).toString("utf8");
    const stderr = Buffer.concat(err).toString("utf8");

    expect(code, stdout + stderr).toBe(1);
    expect(outputHasRegistered(stdout, stderr)).toBe(false);
    expect(stderr).toBe(
      `agent '${id}' was not confirmed as inserted, so its stored row must be read, and that read was refused before it was sent: ` +
        "this command sends the admin credential for it only through the instance guard, which needs the instance's HTTP endpoint, " +
        "and this command did not resolve one. Re-run with --target <the instance's URL>. The seed was refused. " +
        `The insert may already have landed, so the re-run can find agent '${id}' already present.\n`,
    );
    expect(ops).toEqual(["search_by_value", "sql", "insert"]);
  }, 180_000);

  test("an insert that stores a different public key cannot produce a success message", async () => {
    const id = "mismatch-2126";
    storePublicKey = "stored-public-key-not-the-one-written";

    const result = await agentAdd(id);

    expect(result.code).toBe(1);
    expect(ops).toEqual(["search_by_value", "sql", "insert", "search_by_value"]);
    expect(table.get(id)?.publicKey).toBe("stored-public-key-not-the-one-written");
    expect(result.stderr).toContain("stored-public-key-not-the-one-written");
    expect(result.stderr).toContain(`flair agent rotate-key ${id}`);
    expect(result.stderr).toContain(`flair agent remove ${id}`);
    expect(outputHasRegistered(result.stdout, result.stderr)).toBe(false);
    expect(result.stdout).not.toContain("stored-public-key-not-the-one-written");
    expect(result.stderr).toContain("generated or reused by this command");
  });

  test("a read-back row without a usable public key is not reported as a missing row", async () => {
    const id = "nokey-2126";
    searchMode = "row-without-key";

    const result = await agentAdd(id);

    expect(result.code).toBe(1);
    expect(ops).toEqual(["search_by_value", "sql", "insert", "search_by_value"]);
    expect(result.stderr).toContain(`Agent '${id}'`);
    expect(result.stderr).not.toContain(`no Agent row for '${id}'`);
    expect(result.stderr).toContain("usable public key");
    expect(outputHasRegistered(result.stdout, result.stderr)).toBe(false);
  });

  test("a read-back row with a matching public key and no name cannot print registered", async () => {
    const id = "noname-2126";
    searchMode = "row-missing-name";

    const result = await agentAdd(id);

    expect(result.code).toBe(1);
    expect(ops).toEqual(["search_by_value", "sql", "insert", "search_by_value"]);
    expect(result.stderr).toContain("name");
    expect(result.stderr).not.toContain("no Agent row");
    expect(outputHasRegistered(result.stdout, result.stderr)).toBe(false);
  });

  test("a read-back row with a matching public key and a non-string name cannot print registered", async () => {
    const id = "badname-2126";
    searchMode = "row-non-string-name";

    const result = await agentAdd(id);

    expect(result.code).toBe(1);
    expect(ops).toEqual(["search_by_value", "sql", "insert", "search_by_value"]);
    expect(result.stderr).toContain("name");
    expect(outputHasRegistered(result.stdout, result.stderr)).toBe(false);
  });
});

describe("flair#3077 — agent add checks the existing key file before reuse", () => {
  test("a 0644 key is refused before any registration and stays byte-for-byte unchanged", async () => {
    const id = "wide-key-3077";
    mkdirSync(keysDir, { recursive: true });
    const keyPath = join(keysDir, `${id}.key`);
    const prior = Buffer.alloc(32, 9);
    writeFileSync(keyPath, prior);
    chmodSync(keyPath, 0o644);

    const result = await agentAdd(id);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`chmod 600 ${keyPath}`);
    expect(readFileSync(keyPath).equals(prior)).toBe(true);
    expect(ops).not.toContain("insert");
    expect(table.has(id)).toBe(false);
    expect(existsSync(join(keysDir, `${id}.pub`))).toBe(false);
    expect(statSync(keyPath).mode & 0o777).toBe(0o644);
  });

  test("a fresh key is 0600 at its first write under a zero umask", async () => {
    const id = "first-write-3077";
    const keyPath = join(keysDir, `${id}.key`);
    const observed: number[] = [];
    setAgentKeyFileTestHooks({
      beforeFirstWrite: (fd) => {
        observed.push(fstatSync(fd).mode & 0o777);
      },
    });
    const previous = process.umask(0);
    let result: { code: number; stdout: string; stderr: string };
    try {
      result = await agentAdd(id);
    } finally {
      process.umask(previous);
      setAgentKeyFileTestHooks(undefined);
    }
    expect(result.code).toBe(0);
    expect(observed).toEqual([0o600]);
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
  });
});

describe("flair#2126 — a failed lookup is not absence", () => {
  async function refusedBeforeWrite(id: string) {
    const result = await agentAdd(id);
    expect(result.code).toBe(1);
    expect(ops).toEqual(["search_by_value"]);
    expect(ops).not.toContain("insert");
    expect(existsSync(join(keysDir, `${id}.key`))).toBe(false);
    expect(existsSync(join(keysDir, `${id}.pub`))).toBe(false);
    expect(outputHasRegistered(result.stdout, result.stderr)).toBe(false);
    expect(result.stdout).not.toContain("Keypair written");
    expect(result.stdout).not.toContain("Reusing existing key");
    return result;
  }

  test("an empty search body is not absence", async () => {
    searchMode = "empty-body";
    const result = await refusedBeforeWrite("empty-body-2126");
    expect(result.stderr).toContain("empty body");
  });

  test("an unreadable search body is not absence", async () => {
    searchMode = "unreadable";
    const result = await refusedBeforeWrite("unreadable-2126");
    expect(result.stderr).toContain("could not read Agent 'unreadable-2126'");
  });

  test("malformed search rows are not absence", async () => {
    searchMode = "malformed";
    const result = await refusedBeforeWrite("malformed-2126");
    expect(result.stderr).toContain("malformed");
  });

  test("a search that returns a different id is not absence", async () => {
    searchMode = "unexpected-id";
    const result = await refusedBeforeWrite("unexpected-2126");
    expect(result.stderr).toContain("someone-else");
    expect(result.stderr).not.toContain("no Agent row");
  });
});

// flair#2084: the resolved HTTP endpoint (--target, FLAIR_TARGET, or a local
// instance's HTTP port) allows the guard to evaluate the pair for a skipped
// insert's stored-row read. The read occurs when the guard permits it, and
// agent add's final key check follows successful verification. The
// split-host and stored-surface cases are the exceptions.
describe("flair#2084 — agent add reads the stored row after a skipped insert when it has the HTTP endpoint", () => {
  const INSTANCE = "https://agents.invalid";
  /** An ops endpoint on another host than INSTANCE: the guard refuses the stored-row read for the pair. */
  const OTHER_OPS_HOST = "https://ops.invalid";

  /** Send the remote instance's requests (either host) to the mock for the length of `run`. */
  async function viaRemote<T>(run: () => Promise<T>): Promise<T> {
    const realFetch = globalThis.fetch;
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const routed = url.hostname === "agents.invalid" || url.hostname === "ops.invalid";
      return realFetch(routed ? `${baseUrl}${url.pathname}${url.search}` : input, init);
    }) as typeof fetch;
    try {
      return await run();
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  const forms = [
    { name: "--target", run: (id: string) => viaRemote(() => agentAdd(id, ["--target", `${INSTANCE}:9926`, "--ops-target", `${INSTANCE}:9925`])) },
    { name: "FLAIR_TARGET", run: (id: string) => viaRemote(() => agentAdd(id, ["--ops-target", `${INSTANCE}:9925`], { FLAIR_TARGET: `${INSTANCE}:9926` })) },
    {
      name: "the local endpoint",
      run: async (id: string) => {
        // A Harper-shaped process holds both local ports, so the guard's listener proof passes; it relays to the mock.
        const front = await startHarperShapedFront(join(tmpHome, "front"), baseUrl, baseUrl);
        try {
          // No proxy variable: the guard refuses a loopback send while one is set.
          const noProxy = { HTTP_PROXY: "", http_proxy: "", HTTPS_PROXY: "", https_proxy: "", ALL_PROXY: "", all_proxy: "" };
          return await agentAdd(id, ["--port", String(front.httpPort), "--ops-port", String(front.opsPort)], noProxy);
        } finally {
          await front.stop();
        }
      },
    },
  ];

  /** A key file for `id`, and the public key agent add derives from it. */
  function existingKey(id: string): string {
    mkdirSync(keysDir, { recursive: true });
    const seed = randomBytes(32);
    writeFileSync(join(keysDir, `${id}.key`), seed, { mode: 0o600 });
    return Buffer.from(nacl.sign.keyPair.fromSeed(new Uint8Array(seed)).publicKey).toString("base64url");
  }

  for (const form of forms) {
    test(`agent-add:skipped-insert-verified (${form.name})`, async () => {
      const id = "verified-2084";
      const key = existingKey(id);
      skipInsert = true;
      rowAfterLookup = { id, name: id, publicKey: key };

      const result = await form.run(id);

      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(ops).toEqual(["search_by_value", "sql", "insert", "search_by_id", "search_by_value"]);
      expect(result.stdout).toContain(`Agent '${id}' (${id}) registered`);
      expect(result.stdout).toContain(`Public key:  ${key}`);
      expect(result.stderr).not.toContain("Re-run with --target");
    }, 60_000);

    test(`agent-add:skipped-insert-key-check (${form.name})`, async () => {
      const id = "other-key-2084";
      existingKey(id);
      skipInsert = true;
      rowAfterLookup = { id, name: id, publicKey: "a-key-this-command-did-not-write" };

      const result = await form.run(id);

      expect(result.code, result.stdout + result.stderr).toBe(1);
      expect(ops).toEqual(["search_by_value", "sql", "insert", "search_by_id", "search_by_value"]);
      expect(outputHasRegistered(result.stdout, result.stderr)).toBe(false);
      expect(result.stderr).toContain("a-key-this-command-did-not-write");
      expect(result.stderr).toContain("generated or reused by this command");
    }, 60_000);
  }

  // The stored-row request carries the credential to the ops endpoint, after
  // the guard checks it against the resolved HTTP endpoint (from --target or
  // FLAIR_TARGET). Different hosts refuse the request before transmission,
  // and nothing follows the insert.
  const splitHost = [
    { name: "--target", run: (id: string) => viaRemote(() => agentAdd(id, ["--target", `${INSTANCE}:9926`, "--ops-target", `${OTHER_OPS_HOST}:9925`])) },
    { name: "FLAIR_TARGET", run: (id: string) => viaRemote(() => agentAdd(id, ["--ops-target", `${OTHER_OPS_HOST}:9925`], { FLAIR_TARGET: `${INSTANCE}:9926` })) },
  ];
  for (const form of splitHost) {
    test(`agent-add:skipped-insert-split-host (${form.name})`, async () => {
      const id = "split-host-2084";
      const key = existingKey(id);
      skipInsert = true;
      rowAfterLookup = { id, name: id, publicKey: key };

      const result = await form.run(id);

      expect(result.code, result.stdout + result.stderr).toBe(1);
      expect(ops).toEqual(["search_by_value", "sql", "insert"]);
      expect(outputHasRegistered(result.stdout, result.stderr)).toBe(false);
      expect(result.stderr).toBe(
        `agent '${id}' was not confirmed as inserted, and its stored row could not be read (credential_destination_refused: ` +
          `refusing to send the admin credential to ${INSTANCE}:9926 (ops ${OTHER_OPS_HOST}:9925): the ops endpoint ` +
          `${OTHER_OPS_HOST}:9925 is not on the HTTP endpoint's host (agents.invalid). Point the ops endpoint at the HTTP ` +
          "endpoint's host (clear a conflicting --ops-target or FLAIR_OPS_TARGET), then re-run this command.); the seed was refused.\n",
      );
    }, 60_000);
  }

  test("agent-add:skipped-insert-stored-surface (--target)", async () => {
    const id = "surface-2084";
    existingKey(id);
    skipInsert = true;
    rowAfterLookup = { id, name: id, publicKey: "surface-key", kind: "surface" };

    const result = await forms[0].run(id);

    expect(result.code, result.stdout + result.stderr).toBe(1);
    expect(ops).toEqual(["search_by_value", "sql", "insert", "search_by_id"]);
    expect(outputHasRegistered(result.stdout, result.stderr)).toBe(false);
    expect(result.stderr).toContain(`agent '${id}' already exists with a stored kind that may not act (surface_principal_dormant), so the seed was refused.`);
  }, 60_000);
});
