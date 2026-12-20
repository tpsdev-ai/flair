/**
 * principal-add-home-2433.test.ts — flair#2433, flair#2473.
 *
 * `flair principal add` creates the Agent row through the operations API. The
 * HOME ASSIGNMENT on the `insert` is CREATE-ONLY: the resolved home rides on that
 * insert itself (so a row created at write time carries it, even one deleted
 * since the read). An existing row's insert is SKIPPED, so its stored home
 * stands; the following request goes to the Agent resource (mocked here) and
 * omits the home field.
 * A row that appears with a differing non-null home after the read, a differing
 * non-null stored home, and a write-back the resource refuses are each refused by
 * name. The resource's own refusal covers what its confirmation read sees; a
 * change committed after that read and before the write-back commits is not seen
 * (the residual window, flair#2478).
 *
 * Isolated because it drives the process-global commander `program` and stands
 * up an HTTP server in place of the operations API.
 */
import { describe, test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { chmodSync, existsSync, fstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { program } from "../../src/cli.js";
import { setAgentKeyFileTestHooks } from "../../src/lib/agent-key-file.js";
import nacl from "tweetnacl";

let tmpHome: string;
let keysDir: string;
let server: Server;
let inserts: any[];
let updates: any[];
let storedRows: Array<Record<string, unknown>>;
/** Runs between the command's pre-read and its insert, so a test can commit a competing change in that gap. */
let onInsert: (() => void) | undefined;
/** When true, the mock resource answers the guarded write-back with `originator_instance_immutable` (409). */
let writeBackRefused = false;
/** Runs inside the mock's response to the guarded PATCH, before it answers. */
let duringPatch: (() => void) | undefined;
/** When true, the preflight Agent read answers 500, so the row is unreadable. */
let readFails = false;

beforeEach(async () => {
  tmpHome = mkdtempSync(join(tmpdir(), "flair-2433-principal-"));
  keysDir = join(tmpHome, "keys");
  inserts = [];
  updates = [];
  storedRows = [];
  onInsert = undefined;
  writeBackRefused = false;
  duringPatch = undefined;
  readFails = false;
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8") || "{}";
      // The write-back over an existing row goes to the Agent RESOURCE (a REST
      // PATCH to /Agent/:id), not the operations API — the resource runs it in an
      // owned transaction and may refuse it (flair#2473).
      if (req.method === "PATCH" && (req.url ?? "").startsWith("/Agent/")) {
        const record = JSON.parse(raw);
        updates.push({ records: [record] });
        duringPatch?.();
        const answer = writeBackRefused
          ? { error: "originator_instance_immutable", message: "originator_instance_immutable: the stored home differs from the resolved local ID; refusing to change it" }
          : { writtenBack: true };
        res.writeHead(writeBackRefused ? 409 : 200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(answer));
        return;
      }
      const body = JSON.parse(raw);
      let answer: unknown = { ok: true };
      if (body.operation === "sql") answer = [{ id: "inst-local-2433" }];
      else if (body.operation === "search_by_id") {
        if (readFails) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unavailable" }));
          return;
        }
        answer = storedRows;
      }
      else if (body.operation === "insert") {
        inserts.push(body);
        onInsert?.();
        const record = body.records[0];
        const existing = storedRows.some((r) => r.id === record.id);
        if (existing) answer = { inserted_hashes: [], skipped_hashes: [record.id] };
        else {
          storedRows.push(record);
          answer = { inserted_hashes: [record.id], skipped_hashes: [] };
        }
      } else if (body.operation === "update") {
        updates.push(body);
        answer = { update_hashes: [body.records[0].id], skipped_hashes: [] };
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  rmSync(tmpHome, { recursive: true, force: true });
});

let lastErrors: string[] = [];

async function principalAdd(id: string, opsPort: number): Promise<number> {
  const logSpy = spyOn(console, "log").mockImplementation(() => {});
  lastErrors = [];
  const errSpy = spyOn(console, "error").mockImplementation((...args: unknown[]) => { lastErrors.push(args.map(String).join(" ")); });
  const origExit = process.exit;
  process.exit = ((code?: number) => {
    throw new Error(`process.exit(${code ?? 0})`);
  }) as typeof process.exit;
  let code = 0;
  try {
    await program.parseAsync([
      "node", "flair", "principal", "add", id,
      "--ops-port", String(opsPort),
      // The guarded write-back goes to the Agent RESOURCE on the HTTP port.
      "--port", String(opsPort),
      "--admin-pass", "throwaway-admin-pass-not-a-secret",
      "--keys-dir", keysDir,
    ]);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const match = message.match(/^process\.exit\((\d+)\)$/);
    if (!match) throw err;
    code = Number(match[1]);
  } finally {
    process.exit = origExit;
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
  return code;
}

function opsPort(): number {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock ops server has no port");
  return address.port;
}

/** Count Ed25519 keypair generations during one `principal add` run. */
async function principalAddCountingGeneration(id: string, opsPortArg: number): Promise<{ code: number; generated: number }> {
  const realKeyPair = nacl.sign.keyPair;
  const spy = spyOn(nacl.sign, "keyPair");
  // The spy replaces the function object; the command also calls its fromSeed.
  (nacl.sign.keyPair as typeof realKeyPair).fromSeed = realKeyPair.fromSeed;
  try {
    const code = await principalAdd(id, opsPortArg);
    return { code, generated: spy.mock.calls.length };
  } finally {
    spy.mockRestore();
  }
}

describe("flair#2433/#2473 — principal add's home assignment on insert is create-only", () => {
  test("a create (no stored row) inserts the local home", async () => {
    expect(await principalAdd("fresh-id", opsPort())).toBe(0);
    expect(inserts).toHaveLength(1);
    expect(inserts[0].records[0].id).toBe("fresh-id");
    expect(inserts[0].records[0].originatorInstanceId).toBe("inst-local-2433");
    expect(updates).toHaveLength(0);
  });

  test("an existing row is written back without the home field", async () => {
    storedRows = [{ id: "known-id", originatorInstanceId: null }];
    expect(await principalAdd("known-id", opsPort())).toBe(0);
    // The INSERT carries the resolved home — it is create-only, so over an
    // existing row Harper skips it and the stored home stands.
    expect(inserts).toHaveLength(1);
    expect(inserts[0].records[0].originatorInstanceId).toBe("inst-local-2433");
    // The WRITE-BACK omits the home field, so it does not change the stored value.
    expect(updates).toHaveLength(1);
    expect(updates[0].records[0].id).toBe("known-id");
    expect("originatorInstanceId" in updates[0].records[0]).toBe(false);
  });

  test("a row deleted between the read and the write is re-created WITH the local home", async () => {
    // The pre-read found the row, so the old code (which stamped the home only
    // when the pre-read saw none) would insert a home-less row.
    storedRows = [{ id: "gone-id", originatorInstanceId: null }];
    onInsert = () => { storedRows = []; };
    expect(await principalAdd("gone-id", opsPort())).toBe(0);
    expect(inserts).toHaveLength(1);
    expect(inserts[0].records[0].originatorInstanceId, "the re-created row carries no home").toBe("inst-local-2433");
    expect(updates).toHaveLength(0);
    expect(storedRows[0].originatorInstanceId).toBe("inst-local-2433");
  });

  test("a row that appears with a different home after the read is refused, never updated", async () => {
    // The pre-read saw no row, so the create proceeds; a row with a FOREIGN home
    // appears before the insert. Harper skips the create (create-only); the row
    // must be refused, not silently written back.
    onInsert = () => { storedRows = [{ id: "appeared-id", originatorInstanceId: "peer-inst" }]; };
    expect(await principalAdd("appeared-id", opsPort())).toBe(1);
    expect(inserts).toHaveLength(1);
    expect(updates).toHaveLength(0);
    expect(storedRows[0].originatorInstanceId, "the appeared row's home changed").toBe("peer-inst");
  });

  test("a differing non-null stored home is refused with the named error", async () => {
    storedRows = [{ id: "known-id", originatorInstanceId: "peer-inst" }];
    const { code, generated } = await principalAddCountingGeneration("known-id", opsPort());
    expect(code).toBe(1);
    expect(generated, "a preflight refusal generated a key").toBe(0);
    expect(inserts).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });

  test("a surface stored kind is refused before a key is generated or a row inserted", async () => {
    storedRows = [{ id: "known-id", kind: "surface", originatorInstanceId: null }];
    const { code, generated } = await principalAddCountingGeneration("known-id", opsPort());
    expect(code).toBe(1);
    expect(lastErrors.join("\n")).toContain("has a stored kind that may not act (surface_principal_dormant)");
    expect(generated, "a preflight refusal generated a key").toBe(0);
    expect(inserts).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });

  test("a service stored kind is refused before a key is generated or a row inserted", async () => {
    storedRows = [{ id: "known-id", kind: "service", originatorInstanceId: null }];
    const { code, generated } = await principalAddCountingGeneration("known-id", opsPort());
    expect(code).toBe(1);
    expect(lastErrors.join("\n")).toContain("has a stored kind that may not act (principal_policy_invalid)");
    expect(generated, "a preflight refusal generated a key").toBe(0);
    expect(inserts).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });

  test("an explicit null stored kind is refused before a key is generated or a row inserted", async () => {
    storedRows = [{ id: "known-id", kind: null, originatorInstanceId: null }];
    const { code, generated } = await principalAddCountingGeneration("known-id", opsPort());
    expect(code).toBe(1);
    expect(lastErrors.join("\n")).toContain("has a stored kind that may not act (principal_policy_invalid)");
    expect(generated, "a preflight refusal generated a key").toBe(0);
    expect(inserts).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });

  test("an unreadable stored row is refused before a key is generated or a row inserted", async () => {
    storedRows = [{ id: "known-id", originatorInstanceId: null }];
    readFails = true;
    const { code, generated } = await principalAddCountingGeneration("known-id", opsPort());
    expect(code).toBe(1);
    expect(lastErrors.join("\n")).toContain("could not read agent 'known-id' before writing it");
    expect(generated, "a preflight refusal generated a key").toBe(0);
    expect(inserts).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });

  test("a preflight read error is flattened and bounded before key generation", async () => {
    const id = "preflight-error";
    const LINE_BREAK_RUN = "A\r\n\u0085\u2028\u2029\u000b\u000c\u001bB";
    const realFetch = globalThis.fetch;
    let searches = 0;
    globalThis.fetch = (async (input: any, init?: any) => {
      if (init?.method === "POST" && typeof init.body === "string" && init.body.includes('"operation":"search_by_id"')) {
        if (++searches === 1) throw new Error(`${LINE_BREAK_RUN}${"w".repeat(1024 * 1024)}`);
      }
      return realFetch(input, init);
    }) as typeof fetch;
    try {
      const { code, generated } = await principalAddCountingGeneration(id, opsPort());
      expect(code).toBe(1);
      expect(searches).toBe(1);
      expect(lastErrors.join("\n")).toContain(`could not read agent '${id}' before writing it (A B${"w".repeat(197)}...)`);
      expect(generated).toBe(0);
      expect(existsSync(join(keysDir, `${id}.key`))).toBe(false);
      expect(existsSync(join(keysDir, `${id}.pub`))).toBe(false);
      expect(inserts).toHaveLength(0);
      expect(updates).toHaveLength(0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("a write-back the resource refuses for a differing stored home fails by name", async () => {
    storedRows = [{ id: "known-id", originatorInstanceId: null }];
    // Mock the resource's differing-home refusal (`originator_instance_immutable`).
    writeBackRefused = true;
    expect(await principalAdd("known-id", opsPort())).toBe(1);
    expect(lastErrors.join("\n")).toContain("originator_instance_immutable: the stored home differs from the resolved local ID");
    expect(updates).toHaveLength(1);
    expect(storedRows[0].originatorInstanceId, "the row's home changed").toBeNull();
  });
});

describe("flair#3077 — principal add checks the existing key file before reuse", () => {
  test("a 0644 key is refused before any registration and stays byte-for-byte unchanged", async () => {
    const id = "wide-key-3077";
    mkdirSync(keysDir, { recursive: true });
    const keyPath = join(keysDir, `${id}.key`);
    const prior = Buffer.alloc(32, 7);
    writeFileSync(keyPath, prior);
    chmodSync(keyPath, 0o644);

    const { code, generated } = await principalAddCountingGeneration(id, opsPort());

    expect(code).toBe(1);
    expect(generated, "a key-reuse refusal generated a key").toBe(0);
    expect(lastErrors.join("\n")).toContain(`chmod 600 ${keyPath}`);
    expect(readFileSync(keyPath).equals(prior)).toBe(true);
    expect(inserts).toHaveLength(0);
    expect(updates).toHaveLength(0);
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
    let code: number;
    try {
      code = await principalAdd(id, opsPort());
    } finally {
      process.umask(previous);
      setAgentKeyFileTestHooks(undefined);
    }
    expect(code).toBe(0);
    // The private key and then the public key file are each written at 0600.
    expect(observed).toEqual([0o600, 0o600]);
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
  });
});

describe("flair#3452 — a fresh key registered by a competing writer, and a replaced public file", () => {
  function fingerprintOfB64(pubB64url: string): string {
    return createHash("sha256").update(pubB64url).digest("hex");
  }

  test("A refused add preserves the seed registered by a competing writer", async () => {
    const id = "compete-id";
    // Begin with no row. The insert decision sees a row that another writer
    // created, carrying exactly the key this run published.
    onInsert = () => {
      const pub = readFileSync(join(keysDir, `${id}.pub`)).toString("base64url");
      storedRows = [{ id, kind: "agent", originatorInstanceId: "inst-local-2433", publicKey: pub }];
    };
    writeBackRefused = true;

    expect(await principalAdd(id, opsPort())).toBe(1);

    const published = readFileSync(join(keysDir, `${id}.pub`)).toString("base64url");
    expect(storedRows[0].publicKey).toBe(published);    // The guarded PATCH carries no public key, so it cannot have registered one.
    expect(updates).toHaveLength(1);
    expect("publicKey" in updates[0].records[0]).toBe(false);
    const errors = lastErrors.join("\n");
    expect(errors).toContain("This run created");
    expect(errors).toContain(`(fingerprint \`${fingerprintOfB64(published)}\`)`);
    // The retained seed still derives the key the competing row holds.
    const derived = Buffer.from(nacl.sign.keyPair.fromSeed(new Uint8Array(readFileSync(join(keysDir, `${id}.key`)))).publicKey).toString("base64url");
    expect(derived).toBe(String(storedRows[0].publicKey));
  });

  test("a public file replaced during the PATCH survives and the warning names the original fingerprint", async () => {
    const id = "replace-id";
    const replacement = Buffer.alloc(32, 11);
    // An existing row makes the insert skip and reach the guarded PATCH.
    storedRows = [{ id, originatorInstanceId: null }];
    duringPatch = () => writeFileSync(join(keysDir, `${id}.pub`), replacement, { mode: 0o600 });
    writeBackRefused = true;

    expect(await principalAdd(id, opsPort())).toBe(1);

    expect(readFileSync(join(keysDir, `${id}.pub`)).equals(replacement)).toBe(true);
    expect(readFileSync(join(keysDir, `${id}.key`)).length).toBe(32);
    // The warning describes the fingerprint of the key this run published,
    // derived from its seed, not whatever now occupies the path.
    const derived = Buffer.from(nacl.sign.keyPair.fromSeed(new Uint8Array(readFileSync(join(keysDir, `${id}.key`)))).publicKey).toString("base64url");
    const errors = lastErrors.join("\n");
    expect(errors).toContain("This run created");
    expect(errors).toContain(`(fingerprint \`${fingerprintOfB64(derived)}\`)`);
    expect(errors).not.toContain(fingerprintOfB64(replacement.toString("base64url")));
  });
});

describe("Public-path occupancy and publication failure.", () => {
  test("An existing public file prevents generation.", async () => {
    mkdirSync(keysDir, { recursive: true });
    writeFileSync(join(keysDir, "occupied-id.pub"), Buffer.alloc(32, 1), { mode: 0o600 });
    const { code, generated } = await principalAddCountingGeneration("occupied-id", opsPort());
    expect(code).toBe(1);
    expect(generated, "an occupied public path generated a keypair").toBe(0);
    expect(inserts).toHaveLength(0);
  });

  test("A directory at the public path prevents generation.", async () => {
    const id = "dir-public-3452";
    mkdirSync(keysDir, { recursive: true });
    mkdirSync(join(keysDir, `${id}.pub`));
    writeFileSync(join(keysDir, `${id}.pub`, "sentinel"), "keep-me", { mode: 0o600 });
    const { code, generated } = await principalAddCountingGeneration(id, opsPort());
    expect(code).toBe(1);
    expect(generated, "a directory at the public path generated a keypair").toBe(0);
    expect(readFileSync(join(keysDir, `${id}.pub`, "sentinel"), "utf8")).toBe("keep-me");
    expect(readdirSync(keysDir), "a private key file was written beside the directory").toEqual([`${id}.pub`]);
    expect(inserts).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });

  test("a dangling symlink at the public path generates no keypair", async () => {
    mkdirSync(keysDir, { recursive: true });
    symlinkSync(join(tmpHome, "missing-public-target"), join(keysDir, "dangling-id.pub"));
    const { code, generated } = await principalAddCountingGeneration("dangling-id", opsPort());
    expect(code).toBe(1);
    expect(generated, "a dangling public symlink generated a keypair").toBe(0);
    expect(inserts).toHaveLength(0);
  });

  test("a failed public-key byte write keeps the published seed and the original error", async () => {
    const id = "write-fail-id";
    let fileIndex = 0;
    setAgentKeyFileTestHooks({
      beforeFirstWrite: () => { fileIndex += 1; },
      writeSeedFile: (fd, bytes) => {
        if (fileIndex === 2) throw new Error("simulated public-key byte write failure");
        return writeSync(fd, bytes);
      },
    });
    try {
      const { code, generated } = await principalAddCountingGeneration(id, opsPort());
      expect(code).toBe(1);
      expect(generated, "the publication failure generated more than one keypair").toBe(1);
      expect(lastErrors.join("\n")).toContain("simulated public-key byte write failure");
      expect(readFileSync(join(keysDir, `${id}.key`)).length).toBe(32);
      expect(existsSync(join(keysDir, `${id}.pub`))).toBe(false);
      expect(inserts).toHaveLength(0);
    } finally {
      setAgentKeyFileTestHooks(undefined);
    }
  });
});

describe("Both writes prefer the nested transport code.", () => {
  test("prints the nested code on both writes", async () => {
    const realFetch = globalThis.fetch;
    for (const stage of ["insert", "patch"] as const) {
      const id = `transport-${stage}`;
      storedRows = stage === "patch" ? [{ id, originatorInstanceId: null }] : [];
      globalThis.fetch = (async (input: any, init?: any) => {
        const isInsert = init?.method === "POST" && typeof init.body === "string" && init.body.includes('"operation":"insert"');
        const isTarget = stage === "insert" ? isInsert : init?.method === "PATCH";
        if (isTarget) throw Object.assign(new TypeError("socket closed"), { code: "EWRAPPER", cause: { code: "ETRANSPORT3452" } });
        return realFetch(input, init);
      }) as typeof fetch;
      try {
        expect(await principalAdd(id, opsPort())).toBe(1);
        expect(lastErrors.join("\n")).toContain("(ETRANSPORT3452)");
        expect(lastErrors.join("\n")).not.toContain("EWRAPPER");
        expect(lastErrors.join("\n")).not.toContain("TypeError");
      } finally {
        globalThis.fetch = realFetch;
      }
    }
  });

  test("an unexpectedly long nested code is truncated on both writes", async () => {
    const realFetch = globalThis.fetch;
    const longCode = `E${"x".repeat(1024 * 1024)}`;
    const shown = `E${"x".repeat(199)}...`;
    for (const stage of ["insert", "patch"] as const) {
      const id = `long-code-${stage}`;
      storedRows = stage === "patch" ? [{ id, originatorInstanceId: null }] : [];
      globalThis.fetch = (async (input: any, init?: any) => {
        const isInsert = init?.method === "POST" && typeof init.body === "string" && init.body.includes('"operation":"insert"');
        const isTarget = stage === "insert" ? isInsert : init?.method === "PATCH";
        if (isTarget) throw Object.assign(new TypeError("socket closed"), { code: "EWRAPPER", cause: { code: longCode } });
        return realFetch(input, init);
      }) as typeof fetch;
      try {
        expect(await principalAdd(id, opsPort())).toBe(1);
        const errors = lastErrors.join("\n");
        expect(errors).toContain(`(${shown})`);
        expect(errors.length, "a transport label was printed in full").toBeLessThan(4096);
        expect(errors).not.toContain("x".repeat(300));
      } finally {
        globalThis.fetch = realFetch;
      }
    }
  });
});
