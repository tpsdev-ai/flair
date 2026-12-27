/**
 * principal-add-home-2433.test.ts — flair#2433, flair#2473.
 *
 * Isolated because it drives the process-global commander program.
 */
import { describe, test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { existsSync, chmodSync, fstatSync, realpathSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import { simulateProvableInstances } from "../helpers/simulated-instance-guard.ts";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { program } from "../../src/cli.js";
import { setAgentKeyFileTestHooks } from "../../src/lib/agent-key-file.js";
import nacl from "tweetnacl";

let tmpHome: string;
let keysDir: string;
const originalFetch = globalThis.fetch;
let restoreGuard: () => void;
let inserts: any[];
let updates: any[];
let invalidUpdate = false;
let prepareStatus = 200;
let logs: string[];
let requests: string[];
let storedRows: Array<Record<string, unknown>>;
/** Runs between the command's pre-read and its insert, so a test can commit a competing change in that gap. */
let onInsert: (() => void) | undefined;
/** When true, the mock resource answers the guarded write-back with `originator_instance_immutable` (409). */
let writeBackRefused = false;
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
  readFails = false;
  restoreGuard = simulateProvableInstances();
  prepareStatus = 200;
  invalidUpdate = false;
  logs = [];
  requests = [];
  globalThis.fetch = (async (url, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push(body.operation ?? body.op);
    if (String(url) === "http://127.0.0.1:24330/") {
      if (body.operation === "sql") return Response.json([{ id: "inst-local-2433" }]);
      if (body.operation === "search_by_id") return Response.json(storedRows, { status: readFails ? 500 : 200 });
    }
    if (String(url) !== "http://127.0.0.1:24331/AgentAdminMutation") throw new Error("unexpected destination");
    if (body.op === "prepare") {
      if (prepareStatus !== 200) return Response.json({ error: "invalid_agent_command" }, { status: prepareStatus });
      return Response.json({ ...body, protocol: 1, version: null, mode: null });
    }
    if (body.op !== "addPrincipal") throw new Error("unexpected command");
    onInsert?.();
    const { id, publicKey, name, kind, admin, defaultTrustTier, runtime } = body;
    const prior = storedRows.find((row) => row.id === id);
    const updatedAt = new Date().toISOString();
    const fields = { id, name, displayName: name, kind, type: kind, admin, role: admin ? "admin" : "agent",
      status: "active", defaultTrustTier, runtime, updatedAt };
    if (prior) {
      updates.push(body);
      if (writeBackRefused || prior.originatorInstanceId === "peer-inst") {
        return Response.json({ error: "originator_instance_immutable" }, { status: 409 });
      }
      return Response.json({ op: body.op, effect: "updated", update_hashes: [id], skipped_hashes: [],
        stored: invalidUpdate ? { id, updatedAt } : fields });
    }
    inserts.push(body);
    return Response.json({ op: body.op, effect: "inserted", inserted_hashes: [id], skipped_hashes: [],
      stored: { ...fields, publicKey, createdAt: updatedAt, originatorInstanceId: "inst-local-2433" } });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  restoreGuard();
  rmSync(tmpHome, { recursive: true, force: true });
});

let lastErrors: string[] = [];

async function principalAdd(id: string, opsPort: number): Promise<number> {
  const logSpy = spyOn(console, "log").mockImplementation((...args) => { logs.push(args.join(" ")); });
  lastErrors = [];
  const errSpy = spyOn(console, "error").mockImplementation((...args: unknown[]) => { lastErrors.push(args.map(String).join(" ")); });
  const origExit = process.exit;
  process.exit = ((code?: number) => {
    throw new Error(`process.exit(${code ?? 0})`);
  }) as typeof process.exit;
  const previousCode = process.exitCode;
  process.exitCode = 0;
  let code = 0;
  try {
    await program.parseAsync([
      "node", "flair", "principal", "add", id,
      "--ops-port", String(opsPort),
      "--port", "24331",
      "--admin-pass", "throwaway-admin-pass-not-a-secret",
      "--keys-dir", keysDir,
    ]);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const match = message.match(/^process\.exit\((\d+)\)$/);
    if (!match) throw err;
    code = Number(match[1]);
  } finally {
    code ||= Number(process.exitCode);
    process.exitCode = previousCode;
    process.exit = origExit;
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
  return code;
}

function opsPort(): number {
  return 24330;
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
  test("an absent principal leaves home assignment to the server", async () => {
    expect(await principalAdd("fresh-id", opsPort())).toBe(0);
    expect(inserts).toHaveLength(1);
    expect(inserts[0].id).toBe("fresh-id");
    expect(inserts[0]).not.toHaveProperty("originatorInstanceId");
    expect(logs.join(" ")).toContain("Principal 'fresh-id' created");
    expect(updates).toHaveLength(0);
  });

  test("an existing row is written back without the home field", async () => {
    storedRows = [{ id: "known-id", originatorInstanceId: null }];
    expect(await principalAdd("known-id", opsPort())).toBe(0);
    expect(inserts).toHaveLength(0);
    expect(updates).toHaveLength(1);
    expect(updates[0].id).toBe("known-id");
    expect(updates[0]).not.toHaveProperty("originatorInstanceId");
    expect(logs.join(" ")).toContain("Principal 'known-id' updated");
  });

  test("a deletion after preflight accepts a server-stamped create", async () => {
    storedRows = [{ id: "gone-id", originatorInstanceId: null }];
    onInsert = () => { storedRows = []; };
    expect(await principalAdd("gone-id", opsPort())).toBe(0);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).not.toHaveProperty("originatorInstanceId");
    expect(updates).toHaveLength(0);
    expect(logs.join(" ")).toContain("Principal 'gone-id' created");
  });

  test("a row appearing with a different home is refused without retry", async () => {
    onInsert = () => { storedRows = [{ id: "appeared-id", originatorInstanceId: "peer-inst" }]; };
    expect(await principalAdd("appeared-id", opsPort())).toBe(1);
    expect(inserts).toHaveLength(0);
    expect(updates).toHaveLength(1);
    expect(lastErrors.join(" ")).toContain("HTTP 409 originator_instance_immutable");
    expect(lastErrors.join(" ")).toContain("could not confirm that the stored home is local");
    expect(lastErrors.join(" ")).toContain("no row was written");
    expect(lastErrors.join(" ")).not.toContain("recheck");
    expect(requests).toEqual(["sql", "search_by_id", "prepare", "addPrincipal"]);
    expect(existsSync(join(keysDir, "appeared-id.key"))).toBe(true);
    expect(storedRows[0].originatorInstanceId).toBe("peer-inst");
  });

  test("an incomplete write-back is unconfirmed and retains the key", async () => {
    invalidUpdate = true;
    let seed: Buffer | undefined;
    onInsert = () => { seed = readFileSync(join(keysDir, "partial.key")); };
    storedRows = [{ id: "partial", originatorInstanceId: null }];
    expect(await principalAdd("partial", opsPort())).toBe(1);
    expect(updates).toHaveLength(1);
    expect(lastErrors.join(" ")).toContain("malformed success answer");
    expect(lastErrors.join(" ")).toContain("env -u FLAIR_URL flair principal recheck --ops-port 24330 --admin-user admin --admin-pass-file '<path>' -- partial");
    expect(requests).toEqual(["sql", "search_by_id", "prepare", "addPrincipal"]);
    expect(seed?.length).toBe(32);
    expect(readFileSync(join(keysDir, "partial.key")).equals(seed!)).toBe(true);
    expect(lastErrors.join(" ")).toContain(join(keysDir, "partial.key"));
    expect(logs.join(" ")).not.toContain("updated");
    expect(logs.join(" ")).not.toContain("Admin:");
  });

  test("a typed invalid preparation requires upgrade before key handling", async () => {
    prepareStatus = 400;
    expect(await principalAdd("upgrade", opsPort())).toBe(1);
    expect(lastErrors.join(" ")).toContain("Upgrade the instance");
    expect(existsSync(keysDir)).toBe(false);
    expect([...inserts, ...updates]).toEqual([]);
  });

  test("a differing non-null stored home is refused with the named error", async () => {
    storedRows = [{ id: "known-id", originatorInstanceId: "peer-inst" }];
    const { code, generated } = await principalAddCountingGeneration("known-id", opsPort());
    expect(code).toBe(1);
    expect(lastErrors.join(" ")).toContain("originator_instance_immutable");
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
    expect(lastErrors.join("\n")).toContain("originator_instance_immutable");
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
    expect(lastErrors.join("\n")).toContain(`chmod 600 ${realpathSync(keyPath)}`);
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
    expect(storedRows[0].publicKey).toBe(published);
    expect(updates).toHaveLength(1);
    expect(updates[0].publicKey).toBe(published);
    expect(requests).toEqual(["sql", "search_by_id", "prepare", "addPrincipal"]);
    expect(lastErrors.join(" ")).toContain("no row was written");
    const errors = lastErrors.join("\n");
    expect(errors).toContain("This run created");
    expect(errors).toContain(`(fingerprint \`${fingerprintOfB64(published)}\`)`);
    // The retained seed still derives the key the competing row holds.
    const derived = Buffer.from(nacl.sign.keyPair.fromSeed(new Uint8Array(readFileSync(join(keysDir, `${id}.key`)))).publicKey).toString("base64url");
    expect(derived).toBe(String(storedRows[0].publicKey));
  });

  test("a public file replaced during addPrincipal survives and the warning names the original fingerprint", async () => {
    const id = "replace-id";
    const replacement = Buffer.alloc(32, 11);
    storedRows = [{ id, originatorInstanceId: null }];
    onInsert = () => writeFileSync(join(keysDir, `${id}.pub`), replacement, { mode: 0o600 });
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

describe("addPrincipal prefers the nested transport code.", () => {
  test("prints the nested code for absent and existing principals", async () => {
    const realFetch = globalThis.fetch;
    for (const stage of ["absent", "existing"] as const) {
      const id = `transport-${stage}`;
      storedRows = stage === "existing" ? [{ id, originatorInstanceId: null }] : [];
      globalThis.fetch = (async (input: any, init?: any) => {
        const isTarget = init?.method === "POST" && typeof init.body === "string" && init.body.includes('"op":"addPrincipal"');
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

  test("an unexpectedly long nested code is truncated for absent and existing principals", async () => {
    const realFetch = globalThis.fetch;
    const longCode = `E${"x".repeat(1024 * 1024)}`;
    const shown = `E${"x".repeat(199)}...`;
    for (const stage of ["absent", "existing"] as const) {
      const id = `long-code-${stage}`;
      storedRows = stage === "existing" ? [{ id, originatorInstanceId: null }] : [];
      globalThis.fetch = (async (input: any, init?: any) => {
        const isTarget = init?.method === "POST" && typeof init.body === "string" && init.body.includes('"op":"addPrincipal"');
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
