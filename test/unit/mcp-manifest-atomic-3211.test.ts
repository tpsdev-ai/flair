import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, fsyncSync, fstatSync, lstatSync, mkdtempSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { Command } from "commander";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { grantMcpClient, readMcpClientManifest, revokeMcpClient } from "../../src/cli.ts";
import { register, setManifestComponentOwnerForTests } from "../../src/commands/mcp.ts";
import { nodeBin } from "../helpers/node-runtime.ts";
import type { McpClientManifestEntry } from "../../src/commands/mcp.ts";
import { setInstancePairOsReadsForTests } from "../../src/lib/local-instance-pair.ts";
import { simulateProvableInstances } from "../helpers/simulated-instance-guard.ts";

let root: string;
let manifestPath: string;
let keysDir: string;
let restoreGuards: (() => void) | undefined;
let savedFetch: typeof fetch | undefined;

beforeEach(() => {
  restoreGuards = simulateProvableInstances();
  root = mkdtempSync(join(tmpdir(), "flair-manifest-3211-"));
  manifestPath = join(root, "mcp-clients.json");
  keysDir = join(root, "keys");
});
afterEach(() => {
  if (savedFetch !== undefined) { globalThis.fetch = savedFetch; savedFetch = undefined; }
  restoreGuards?.();
  restoreGuards = undefined;
  setManifestComponentOwnerForTests(undefined);
  rmSync(root, { recursive: true, force: true });
});

function params(name: string) {
  return { name, keysDir, manifestPath, issuer: "https://flair.example.test", opsPortOrUrl: 19925, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "test-pass" };
}

function operations() {
  const committed = new Set<string>();
  const deleted: string[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    if (String(_url).includes(".well-known/oauth-authorization-server")) {
      return Response.json({ issuer: "https://flair.example.test" });
    }
    const body = JSON.parse(String(init?.body));
    if (body.op === "prepare") {
      if (body.for === "remove") {
        return Response.json({ op: "prepare", for: "remove", id: body.id, protocol: 1, mode: null, version: "1" });
      }
      return Response.json({ op: "prepare", for: body.for, id: body.id, protocol: 1, mode: "mcpClient", version: null });
    }
    if (body.op === "insertAgent") {
      committed.add(body.id);
      const createdAt = "2026-01-01T00:00:00.000Z";
      return Response.json({
        op: "insertAgent", effect: "inserted", inserted_hashes: [body.id], skipped_hashes: [], version: "1",
        stored: { id: body.id, name: body.id, displayName: body.id, type: "agent", kind: "agent", status: "active",
          admin: false, defaultTrustTier: "unverified", publicKey: body.publicKey, runtime: "headless",
          createdAt, updatedAt: createdAt, originatorInstanceId: null },
      });
    }
    if (body.op === "remove") {
      if (committed.delete(body.id)) {
        deleted.push(body.id);
        return Response.json({ op: "remove", effect: "deleted", deleted_hashes: [body.id], skipped_hashes: [], stored: null });
      }
      return Response.json({ error: "agent_not_found" }, { status: 404 });
    }
    if (body.operation === "sql" && /^\s*DELETE\s/i.test(String(body.sql ?? ""))) {
      const id = /id = '([^']*)'/i.exec(String(body.sql))?.[1];
      if (id && committed.delete(id)) {
        deleted.push(id);
        return Response.json({ deleted_hashes: [id], skipped_hashes: [] });
      }
      return Response.json({ deleted_hashes: [], skipped_hashes: id ? [id] : [] });
    }
    if (body.operation === "delete") {
      body.ids.forEach((id: string) => { committed.delete(id); deleted.push(id); });
      return Response.json({ deleted_hashes: body.ids, skipped_hashes: [] });
    }
    return Response.json([]);
  }) as typeof fetch;
  if (savedFetch === undefined) savedFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  return { fetchImpl, committed, deleted };
}

const earlier = ["earlier-a", "earlier-b", "earlier-c"];
const limitEnv = { ...process.env, FLAIR_TEST_ALLOW_BUN_HARPER: "set a real file-size limit in a shell before executing verified Node" };

async function seed() {
  const ops = operations();
  mkdirSync(keysDir, { mode: 0o700 });
  const entries: McpClientManifestEntry[] = earlier.map(name => {
    const keyFile = join(keysDir, `${name}.key`);
    const pubKeyFile = join(keysDir, `${name}.pub`);
    writeFileSync(keyFile, Buffer.alloc(32), { mode: 0o600 });
    writeFileSync(pubKeyFile, Buffer.alloc(32), { mode: 0o600 });
    ops.committed.add(name);
    return {
      name, agentId: name, clientId: `${params(name).issuer}/MCPClientMetadata/${name}`,
      keyFile, pubKeyFile, issuer: params(name).issuer, createdAt: "2026-01-01T00:00:00.000Z", status: "active",
    };
  });
  const bytes = Buffer.from(JSON.stringify(entries, null, 2) + "\n");
  writeFileSync(manifestPath, bytes, { mode: 0o600 });
  return { ...ops, bytes };
}

function expectNoTemp() {
  expect(readdirSync(root).sort()).toEqual(["keys", "mcp-clients.json"]);
}

async function revokeEarlier(fetchImpl: typeof fetch) {
  expect(readMcpClientManifest(manifestPath).map(entry => entry.name)).toEqual(earlier);
  for (const name of earlier) {
    expect((await revokeMcpClient(params(name), { fetchImpl })).entry.name).toBe(name);
    expect(readMcpClientManifest(manifestPath).some(entry => entry.name === name)).toBe(false);
    expect(existsSync(join(keysDir, `${name}.key`))).toBe(false);
    expect(existsSync(join(keysDir, `${name}.pub`))).toBe(false);
  }
  expect(readMcpClientManifest(manifestPath)).toEqual([]);
}

function observeManifest(before: Buffer) {
  let descriptor: number | undefined;
  let tempName: string | undefined;
  const calls: string[] = [];
  return {
    calls,
    get descriptor() { return descriptor!; },
    get tempName() { return tempName!; },
    writeManifestData(fd: number, data: string) {
      descriptor = fd;
      const temps = readdirSync(root).filter(name => name.startsWith("mcp-clients.json.tmp-"));
      expect(temps).toHaveLength(1);
      tempName = temps[0];
      expect(tempName).toMatch(/^mcp-clients\.json\.tmp-[0-9a-f]{32}$/);
      expect(statSync(join(root, tempName)).ino).toBe(fstatSync(fd).ino);
      expect(fstatSync(fd).mode & 0o777).toBe(0o600);
      expect(readFileSync(manifestPath)).toEqual(Buffer.from(before));
      calls.push("write");
      writeFileSync(fd, data);
    },
    manifestFileOps: {
      fsyncSync(fd: number) {
        if (!fstatSync(fd).isDirectory()) {
          expect(fd).toBe(descriptor!);
          calls.push("fsync");
        }
        fsyncSync(fd);
      },
      closeSync(fd: number) {
        if (!fstatSync(fd).isDirectory()) {
          expect(fd).toBe(descriptor!);
          calls.push("close");
        }
        closeSync(fd);
      },
      renameSync(from: Parameters<typeof renameSync>[0], to: Parameters<typeof renameSync>[1]) {
        calls.push("rename");
        expect(basename(String(from))).toBe(tempName!);
        expect(to).toBe(manifestPath);
        expect(() => fstatSync(descriptor!)).toThrow();
        renameSync(from, to);
      },
    },
  };
}

describe("MCP manifest atomic replacement", () => {
  test("a partial grant write preserves earlier clients and rolls back the new client", async () => {
    const ops = await seed();
    const failure = new Error("injected partial write");
    let descriptor: number | undefined;
    let bytesWritten = 0;
    await expect(grantMcpClient(params("next-client"), {
      fetchImpl: ops.fetchImpl,
      writeManifestData(fd, data) {
        descriptor = fd;
        expect(fstatSync(fd).mode & 0o777).toBe(0o600);
        bytesWritten = writeSync(fd, data.slice(0, 128));
        expect(fstatSync(fd).size).toBe(bytesWritten);
        throw failure;
      },
    })).rejects.toThrow("injected partial write");
    expect(bytesWritten).toBe(128);
    expect(() => fstatSync(descriptor!)).toThrow();
    expect(readFileSync(manifestPath)).toEqual(ops.bytes);
    expectNoTemp();
    expect([...ops.committed]).toEqual(earlier);
    expect(ops.deleted).toEqual(["next-client"]);
    expect(readdirSync(keysDir).sort()).toEqual(earlier.flatMap(name => [`${name}.key`, `${name}.pub`]).sort());
    await revokeEarlier(ops.fetchImpl);
    expect([...ops.committed]).toEqual([]);
  });

  test("a partial revoke write preserves the manifest and removes its temp file", async () => {
    const ops = await seed();
    let bytesWritten = 0;
    await expect(revokeMcpClient(params(earlier[0]), {
      fetchImpl: ops.fetchImpl,
      writeManifestData(fd, data) {
        bytesWritten = writeSync(fd, data.slice(0, 128));
        throw new Error("partial revoke write");
      },
    })).rejects.toThrow("partial revoke write");
    expect(bytesWritten).toBe(128);
    expect(readFileSync(manifestPath)).toEqual(ops.bytes);
    expectNoTemp();
    expect(ops.deleted).toEqual([earlier[0]]);
    expect([...ops.committed]).toEqual(earlier.slice(1));
    expect(readdirSync(keysDir).sort()).toEqual(earlier.slice(1).flatMap(name => [`${name}.key`, `${name}.pub`]).sort());
  });

  test("successful grant and revoke publish the expected JSON with mode 0600", async () => {
    const ops = await seed();
    const before = statSync(manifestPath);
    const grant = observeManifest(ops.bytes);
    const { entry } = await grantMcpClient(params("next-client"), { fetchImpl: ops.fetchImpl, ...grant });
    expect(grant.calls).toEqual(["write", "fsync", "close", "rename"]);
    expect(() => fstatSync(grant.descriptor)).toThrow();
    expect(readFileSync(manifestPath, "utf8")).toBe(JSON.stringify([...JSON.parse(ops.bytes.toString()), entry], null, 2) + "\n");
    expect(statSync(manifestPath).ino).not.toBe(before.ino);
    expect(statSync(manifestPath).mode & 0o777).toBe(0o600);
    expectNoTemp();
    const revoke = observeManifest(readFileSync(manifestPath));
    await revokeMcpClient(params("next-client"), { fetchImpl: ops.fetchImpl, ...revoke });
    expect(revoke.calls).toEqual(["write", "fsync", "close", "rename"]);
    expect(() => fstatSync(revoke.descriptor)).toThrow();
    expect(revoke.tempName).not.toBe(grant.tempName);
    expect(readFileSync(manifestPath)).toEqual(ops.bytes);
    expect(statSync(manifestPath).mode & 0o777).toBe(0o600);
    expectNoTemp();
  });

  test("a directory sync failure after rename leaves the grant committed", async () => {
    const ops = await seed();
    const before = statSync(manifestPath);
    let atDirectorySync: McpClientManifestEntry[] | undefined;
    let inodeAtDirectorySync: number | undefined;
    const { entry } = await grantMcpClient(params("next-client"), {
      fetchImpl: ops.fetchImpl,
      manifestFileOps: {
        fsyncSync(fd) {
          if (fstatSync(fd).isDirectory()) {
            atDirectorySync = readMcpClientManifest(manifestPath);
            inodeAtDirectorySync = statSync(manifestPath).ino;
            throw new Error("injected directory sync failure");
          }
          fsyncSync(fd);
        },
      },
    });
    const expected = [...JSON.parse(ops.bytes.toString()), entry];
    expect(atDirectorySync).toEqual(expected);
    expect(inodeAtDirectorySync).not.toBe(before.ino);
    expect(readMcpClientManifest(manifestPath)).toEqual(expected);
    expect(ops.deleted).toEqual([]);
    expect([...ops.committed]).toEqual([...earlier, "next-client"]);
    expect(existsSync(entry.keyFile)).toBe(true);
    expect(existsSync(entry.pubKeyFile)).toBe(true);
    expectNoTemp();
  });

  test.each(["file", "symlink"] as const)("an occupied temp %s rejects without changing it", async kind => {
    const ops = await seed();
    const suffix = "0123456789abcdef0123456789abcdef";
    const temp = `${manifestPath}.tmp-${suffix}`;
    const target = join(root, "temp-target");
    if (kind === "symlink") {
      writeFileSync(target, "target sentinel");
      symlinkSync(target, temp);
    } else {
      writeFileSync(temp, "temp sentinel", { mode: 0o640 });
    }
    const before = lstatSync(temp);
    const content = readFileSync(temp);
    let failure: Error & { cause?: NodeJS.ErrnoException } | undefined;
    try {
      await grantMcpClient(params("next-client"), { fetchImpl: ops.fetchImpl, manifestTempSuffix: () => suffix });
    } catch (error) {
      failure = error as typeof failure;
    }
    expect(failure?.cause?.code).toBe("EEXIST");
    expect(readFileSync(manifestPath)).toEqual(ops.bytes);
    expect(lstatSync(temp).ino).toBe(before.ino);
    expect(lstatSync(temp).mode).toBe(before.mode);
    expect(readFileSync(temp)).toEqual(content);
    if (kind === "symlink") {
      expect(lstatSync(temp).isSymbolicLink()).toBe(true);
      expect(readlinkSync(temp)).toBe(target);
      expect(readFileSync(target, "utf8")).toBe("target sentinel");
    }
    expect(readdirSync(root).sort()).toEqual(["keys", "mcp-clients.json", basename(temp), ...(kind === "symlink" ? ["temp-target"] : [])].sort());
    expect([...ops.committed]).toEqual(earlier);
    expect(ops.deleted).toEqual(["next-client"]);
    expect(readdirSync(keysDir).sort()).toEqual(earlier.flatMap(name => [`${name}.key`, `${name}.pub`]).sort());
  });

  test("a close error does not retry a reused descriptor", async () => {
    const ops = await seed();
    let descriptor: number | undefined;
    let reused: number | undefined;
    let closes = 0;
    try {
      await expect(grantMcpClient(params("next-client"), {
        fetchImpl: ops.fetchImpl,
        writeManifestData(fd, data) {
          descriptor = fd;
          writeFileSync(fd, data);
        },
        manifestFileOps: {
          closeSync(fd) {
            closes++;
            closeSync(fd);
            reused = openSync(join(root, "unrelated"), "wx", 0o600);
            throw new Error("injected close failure");
          },
        },
      })).rejects.toThrow("injected close failure");
      expect(closes).toBe(1);
      expect(reused).toBe(descriptor);
      expect(fstatSync(reused!).isFile()).toBe(true);
      expect(readFileSync(manifestPath)).toEqual(ops.bytes);
      expect(ops.deleted).toEqual(["next-client"]);
      expect([...ops.committed]).toEqual(earlier);
      expect(readdirSync(keysDir).sort()).toEqual(earlier.flatMap(name => [`${name}.key`, `${name}.pub`]).sort());
    } finally {
      if (reused !== undefined) {
        try { closeSync(reused); } catch { /* mutation may have closed it */ }
      }
    }
  });

  test("rename failure cleans the temp file and rolls back the grant", async () => {
    mkdirSync(manifestPath);
    writeFileSync(join(manifestPath, "sentinel"), "keep");
    const ops = operations();
    await expect(grantMcpClient(params("next-client"), ops)).rejects.toThrow();
    expect(readFileSync(join(manifestPath, "sentinel"), "utf8")).toBe("keep");
    expectNoTemp();
    expect(readdirSync(keysDir)).toEqual([]);
    expect([...ops.committed]).toEqual([]);
    expect(ops.deleted).toEqual(["next-client"]);
  });

  const limitAvailable = process.platform !== "win32" && spawnSync("/bin/sh", ["-c", 'trap "" XFSZ && ulimit -f 1'], { env: limitEnv, timeout: 2_000 }).status === 0;
  test.skipIf(!limitAvailable)("ulimit partial write preserves the seeded manifest and earlier clients", async () => {
    const ops = await seed();
    // argv stays literal so the test-tree shell scan (shell-spawn-repo-2603) can read it; the runtime values travel in the child env.
    const child = spawnSync("/bin/sh", [
      "-c", 'trap "" XFSZ; ulimit -f 1 || exit 77; exec "$MCP_LIMIT_NODE" "$MCP_LIMIT_FIXTURE" "$MCP_LIMIT_PARAMS"',
    ], {
      env: {
        ...limitEnv,
        MCP_LIMIT_NODE: nodeBin(),
        MCP_LIMIT_FIXTURE: resolve("test/fixtures/mcp-manifest-file-limit-3211.mjs"),
        MCP_LIMIT_PARAMS: JSON.stringify(params("next-client")),
      },
      encoding: "utf8", timeout: 15_000,
    });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    const result = JSON.parse(child.stdout);
    expect(result.partial.code).toBe("EFBIG");
    expect(result.partial.bytes).toBeGreaterThan(0);
    expect(result.partial.bytes).toBeLessThan(ops.bytes.length);
    expect(result.failure.code).toBe("EFBIG");
    expect(result.failure.message).toContain("was deleted and its key files were removed");
    expect(result.deleted).toEqual(["next-client"]);
    expect(result.committed).toEqual(earlier);
    expect(readFileSync(manifestPath)).toEqual(ops.bytes);
    expectNoTemp();
    expect(readdirSync(keysDir).sort()).toEqual(earlier.flatMap(name => [`${name}.key`, `${name}.pub`]).sort());
    await revokeEarlier(ops.fetchImpl);
  }, 20_000);

  test.skipIf(process.platform === "win32")("POSIX: grant and revoke work through a manifest directory that is a symlink, and keep the link (#3329)", async () => {
    const ops = operations();
    const realParent = join(root, "real-manifest-dir");
    const stickyDir = join(root, "sticky-with-links");
    mkdirSync(realParent, { mode: 0o700 });
    mkdirSync(stickyDir);
    chmodSync(stickyDir, 0o1777);
    // An absolute target, a relative one with `..` in a sticky directory, and a link to that link.
    const links: Array<[string, string]> = [
      [join(root, "link-absolute"), realParent],
      [join(stickyDir, "link-relative"), "../real-manifest-dir/."],
      [join(root, "link-to-link"), "sticky-with-links/link-relative"],
    ];
    for (const [link, target] of links) {
      symlinkSync(target, link);
      const linkedManifest = join(link, "mcp-clients.json");
      await grantMcpClient({ ...params("symlink-client"), manifestPath: linkedManifest }, { fetchImpl: ops.fetchImpl });
      expect(readMcpClientManifest(join(realParent, "mcp-clients.json")).map((e) => e.name)).toEqual(["symlink-client"]);
      await revokeMcpClient({ ...params("symlink-client"), manifestPath: linkedManifest }, { fetchImpl: ops.fetchImpl });
      expect(readMcpClientManifest(join(realParent, "mcp-clients.json"))).toEqual([]);
      expect(readdirSync(realParent)).toEqual(["mcp-clients.json"]);
      expect(readlinkSync(link)).toBe(target);
    }
    // A link that root owns is accepted too, as macOS has for /var.
    const rootLink = join(realpathSync.native(root), "link-absolute");
    let asked = 0;
    setManifestComponentOwnerForTests((p) => (p === rootLink ? (asked++, 0) : undefined));
    await grantMcpClient({ ...params("root-link-client"), manifestPath: join(root, "link-absolute", "mcp-clients.json") }, { fetchImpl: ops.fetchImpl });
    expect(asked, "the link's owner was looked at").toBeGreaterThan(0);
    expect(readMcpClientManifest(join(realParent, "mcp-clients.json")).map((e) => e.name)).toEqual(["root-link-client"]);
  });

  test.skipIf(process.platform === "win32" || typeof process.getuid !== "function")("POSIX: refuses a path another user can redirect at a link, before any ops call or key change (#3329)", async () => {
    const ops = await seed();
    const real = realpathSync.native(root);
    const foreign = process.getuid!() + 1;
    const at = (...parts: string[]) => join(root, ...parts);
    mkdirSync(at("real"), { mode: 0o700 });
    writeFileSync(at("real", "mcp-clients.json"), ops.bytes, { mode: 0o600 });
    for (const dir of ["open", "mine"]) mkdirSync(at(dir), { mode: 0o700 });
    chmodSync(at("open"), 0o770); // group write alone; write for others alone has its own test
    writeFileSync(at("file"), "");
    const links: Array<[string, string]> = [
      ["to-open", at("open")], ["open/last", at("real")], ["via-open", at("open", "last")],
      ["mine/hop", at("real")], ["via-hop", at("mine", "hop")],
      ["to-nothing", at("gone")], ["via-nothing", at("to-nothing")], ["via-file", at("file", "x")],
    ];
    for (const [link, target] of links) symlinkSync(target, at(link));
    const open = `has group- or world-writable ancestor ${join(real, "open")} without sticky bit; remove group and world write from it (chmod go-w), then retry`;
    const cases: Array<[string, string]> = [
      ["to-open/last", open], // the last link lies in a directory that others can write to
      ["to-open/new", open], // a missing directory would be created in such a directory
      ["via-open", open], // the link's target passes through such a directory
      ["via-hop", `has symbolic-link component ${join(real, "mine", "hop")} owned by uid ${foreign}`],
      ["to-nothing/sub", `: symlink ${join(real, "to-nothing")} leads to ${join(real, "gone")}, which does not exist; create that directory or correct the link, then retry`],
      ["via-nothing", `: symlink ${join(real, "via-nothing")} leads to ${join(real, "gone")}, which does not exist; create that directory or correct the link, then retry`],
      ["via-file", `is not a directory (${join(real, "file")})`],
      ["n".repeat(300), "ENAMETOOLONG"], // a component that cannot be read is not a missing one
    ];
    setManifestComponentOwnerForTests((p) => (p === join(real, "mine", "hop") ? foreign : undefined));
    const keysBefore = readdirSync(keysDir).sort();
    let calls = 0;
    const noFetch = (async () => { calls++; return new Response("[]"); }) as unknown as typeof fetch;
    for (const [dir, reason] of cases) {
      const message = reason === "ENAMETOOLONG" ? reason : `manifest directory ${at(dir)}${reason.startsWith(":") ? "" : " "}${reason}`;
      const manifestPath = at(dir, "mcp-clients.json");
      await expect(grantMcpClient({ ...params("redirect-refused"), manifestPath }, { fetchImpl: noFetch })).rejects.toThrow(message);
      await expect(revokeMcpClient({ ...params(earlier[0]), manifestPath }, { fetchImpl: noFetch })).rejects.toThrow(message);
    }
    expect(calls).toBe(0);
    expect(readdirSync(keysDir).sort()).toEqual(keysBefore);
    expect(readFileSync(at("real", "mcp-clients.json"))).toEqual(ops.bytes);
    expect(readdirSync(at("open"))).toEqual(["last"]);
  });

  test.skipIf(process.platform === "win32" || typeof process.getuid !== "function")("POSIX: refuses a symlinked manifest directory whose link or target fails the check, before any ops call or key change (#3329)", async () => {
    const ops = await seed();
    const realParent = join(root, "real-refused-dir");
    const linkParent = join(root, "link-refused-dir");
    mkdirSync(realParent, { mode: 0o700 });
    writeFileSync(join(realParent, "mcp-clients.json"), ops.bytes, { mode: 0o600 });
    symlinkSync(realParent, linkParent);
    const keysBefore = readdirSync(keysDir).sort();
    const foreign = process.getuid!() + 1;
    const resolvedParent = realpathSync.native(realParent);
    const resolvedLink = join(realpathSync.native(root), "link-refused-dir");
    let calls = 0;
    const noFetch = (async () => { calls++; return new Response("[]"); }) as unknown as typeof fetch;
    const cases: Array<[() => void, string]> = [
      [() => setManifestComponentOwnerForTests((p) => (p === resolvedLink ? foreign : undefined)), ` has symbolic-link component ${resolvedLink} owned by uid ${foreign}`],
      [() => setManifestComponentOwnerForTests((p) => (p === resolvedParent ? foreign : undefined)), " is not owned by the current user"],
      [() => chmodSync(realParent, 0o770), " is group- or world-writable; remove group and world write from it (chmod go-w), then retry"],
      [() => renameSync(realParent, `${realParent}-moved`), `: symlink ${resolvedLink} leads to ${resolvedParent}, which does not exist; create that directory or correct the link, then retry`],
      [() => symlinkSync(linkParent, realParent), " passes more than 32 symlinks; correct the link "],
    ];
    for (const [arrange, reason] of cases) {
      setManifestComponentOwnerForTests(undefined);
      arrange();
      const message = `manifest directory ${linkParent}${reason}`;
      const manifestPath = join(linkParent, "mcp-clients.json");
      await expect(grantMcpClient({ ...params("symlink-refused"), manifestPath }, { fetchImpl: noFetch })).rejects.toThrow(message);
      await expect(revokeMcpClient({ ...params(earlier[0]), manifestPath }, { fetchImpl: noFetch })).rejects.toThrow(message);
    }
    expect(calls).toBe(0);
    expect(readdirSync(keysDir).sort()).toEqual(keysBefore);
    expect(readFileSync(join(`${realParent}-moved`, "mcp-clients.json"))).toEqual(ops.bytes);
  });

  test.skipIf(process.platform === "win32" || typeof process.getuid !== "function")("POSIX: late revoke refusal preserves the cause and reports the delete acknowledgement, removed paths and pending manifest update (#3329)", async () => {
    const ops = await seed();
    const seededDir = join(root, "seeded-revoke-late");
    mkdirSync(seededDir, { recursive: true, mode: 0o700 });
    const seededManifest = join(seededDir, "mcp-clients.json");
    writeFileSync(seededManifest, ops.bytes, { mode: 0o600 });
    const currentUid = process.getuid!();
    // The administrator command sends through globalThis.fetch, not through fetchImpl.
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const res = await ops.fetchImpl(url as RequestInfo | URL, init);
      if (JSON.parse(String(init?.body)).op === "remove") {
        setManifestComponentOwnerForTests((p) => (p === seededDir || p === realpathSync.native(seededDir) ? currentUid + 1 : undefined));
      }
      return res;
    }) as typeof fetch;

    let caught: unknown;
    try {
      await revokeMcpClient({ ...params(earlier[0]), manifestPath: seededManifest }, { fetchImpl: ops.fetchImpl });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    const err = caught as Error & { cause?: unknown };
    const [entry] = JSON.parse(ops.bytes.toString()) as McpClientManifestEntry[];
    expect(err.message).toStartWith(`Agent '${entry.agentId}' was deleted on http://127.0.0.1:8123. Updating manifest ${seededManifest} failed (`);
    expect(err.message).toContain(
      `Removed local key files: ${entry.keyFile}, ${entry.pubKeyFile}.`
    );
    expect(readdirSync(keysDir).sort()).toEqual(
      earlier.slice(1).flatMap(n => [`${n}.key`, `${n}.pub`]).sort()
    );
    expect(err.message).toContain(`The manifest still needs updating: correct that, then run \`flair mcp revoke ${entry.name}\` again with the same options.`);
    expect(err.cause).toBeInstanceOf(Error);
    expect((err.cause as Error).message).toContain("is not owned by the current user");
    expect(readFileSync(seededManifest)).toEqual(ops.bytes);
    expect(readdirSync(seededDir)).toEqual(["mcp-clients.json"]);
  });

  test("relative --manifest writes the requested file and preserves the working directory mode on POSIX", async () => {
    const relDir = join(root, "rel-cwd");
    mkdirSync(relDir, { mode: 0o755 });
    if (process.platform !== "win32") chmodSync(relDir, 0o755);

    const ops = operations();
    const prevCwd = process.cwd();
    const prevFetch = globalThis.fetch;
    const prevLog = console.log;
    const prevExit = process.exit;
    const stdoutLines: string[] = [];

    try {
      process.chdir(relDir);
      globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
        if (String(url).includes("/.well-known/oauth-authorization-server")) {
          return Response.json({
            issuer: "https://flair.example.test",
            token_endpoint: "https://flair.example.test/oauth/mcp/token",
            client_id_metadata_document_supported: true,
            token_endpoint_auth_methods_supported: ["none"],
          });
        }
        // The command proves its HTTP/operations pair with one configuration read.
        if (JSON.parse(String(init?.body)).operation === "get_configuration") {
          return Response.json({ http: { port: 8123 }, operationsApi: { network: { port: 19925 } } });
        }
        return ops.fetchImpl(url as RequestInfo | URL, init);
      }) as typeof fetch;
      setInstancePairOsReadsForTests({
        listeners: () => ({ kind: "listeners" as const, pids: [4242] }),
        birth: () => ({ kind: "birth" as const, id: "4242@100" }),
        commandLine: () => "node /tmp/x/node_modules/harper/dist/bin/harper.js",
      });
      console.log = (...args: unknown[]) => { stdoutLines.push(args.map(String).join(" ")); };
      process.exit = ((code: number) => { throw new Error(`unexpected exit ${code}`); }) as typeof process.exit;

      const program = new Command();
      register(program);
      await program.parseAsync([
        "node", "flair", "mcp", "grant", "rel-client",
        "--issuer", "https://flair.example.test",
        "--keys-dir", keysDir,
        "--manifest", "mcp-clients.json",
        "--admin-pass", "test-pass",
        "--ops-port", "19925",
        "--json",
      ]);

      if (process.platform !== "win32") {
        expect(statSync(relDir).mode & 0o777).toBe(0o755);
      }
      const parsed = JSON.parse(stdoutLines.join("\n"));
      expect(parsed.entry.name).toBe("rel-client");
      const written = JSON.parse(readFileSync(join(relDir, "mcp-clients.json"), "utf8")) as McpClientManifestEntry[];
      expect(written.map((e) => e.name)).toContain("rel-client");
    } finally {
      process.chdir(prevCwd);
      setInstancePairOsReadsForTests(null);
      globalThis.fetch = prevFetch;
      console.log = prevLog;
      process.exit = prevExit;
    }
  });

  test("refuses a regular file as the manifest parent before any ops call or key write on grant (#3329)", async () => {
    const fileParent = join(root, "regular-parent");
    writeFileSync(fileParent, "occupied");
    let calls = 0;
    const fetchImpl = (async () => { calls++; return new Response("[]"); }) as unknown as typeof fetch;
    await expect(
      grantMcpClient({ ...params("file-parent-grant"), manifestPath: join(fileParent, "mcp-clients.json") }, { fetchImpl }),
    ).rejects.toThrow(/is not a directory/);
    expect(calls).toBe(0);
    expect(existsSync(keysDir)).toBe(false);
    expect(readFileSync(fileParent, "utf8")).toBe("occupied");
  });

  test("refuses a regular file as the manifest parent before any ops call on revoke (#3329)", async () => {
    const fileParent = join(root, "regular-parent-revoke");
    writeFileSync(fileParent, "occupied");
    let calls = 0;
    const fetchImpl = (async () => { calls++; return new Response("{}"); }) as unknown as typeof fetch;
    await expect(
      revokeMcpClient({ ...params("file-parent-revoke"), manifestPath: join(fileParent, "mcp-clients.json") }, { fetchImpl }),
    ).rejects.toThrow(/is not a directory/);
    expect(calls).toBe(0);
    expect(readFileSync(fileParent, "utf8")).toBe("occupied");
  });

  test.skipIf(process.platform === "win32")("POSIX: refuses an ancestor that only others can write to (0757) without sticky bit before any ops call or key write when manifestDir does not exist yet (#3329)", async () => {
    const openAncestor = join(root, "world-writable-ancestor");
    mkdirSync(openAncestor, { mode: 0o755 });
    chmodSync(openAncestor, 0o757); // write for others alone; the links test has group write alone
    const nestedManifest = join(openAncestor, "nested", "mcp-clients.json");
    let calls = 0;
    const fetchImpl = (async () => { calls++; return new Response("[]"); }) as unknown as typeof fetch;
    await expect(
      grantMcpClient({ ...params("sticky-refuse"), manifestPath: nestedManifest }, { fetchImpl }),
    ).rejects.toThrow(/without sticky bit/);
    expect(calls).toBe(0);
    expect(existsSync(keysDir)).toBe(false);
    expect(existsSync(join(openAncestor, "nested"))).toBe(false);
  });

  test("grant into a manifest parent that does not exist yet creates the directory and writes the manifest (#3329)", async () => {
    const freshDir = join(root, "fresh-parent");
    const freshManifest = join(freshDir, "mcp-clients.json");
    expect(existsSync(freshDir)).toBe(false);
    const ops = operations();
    const { entry } = await grantMcpClient({ ...params("fresh-parent-client"), manifestPath: freshManifest }, { fetchImpl: ops.fetchImpl });
    expect(statSync(freshDir).isDirectory()).toBe(true);
    expect(readMcpClientManifest(freshManifest)).toEqual([entry]);
    expect([...ops.committed]).toEqual(["fresh-parent-client"]);
  });

  test.skipIf(process.platform === "win32" || typeof process.getuid !== "function")("POSIX: grant accepts a 0o1777 root-owned ancestor above a user-owned manifest directory (#3329)", async () => {
    const stickyAncestor = join(root, "sticky-ancestor");
    const userDir = join(stickyAncestor, "user-dir");
    mkdirSync(userDir, { recursive: true, mode: 0o700 });
    chmodSync(stickyAncestor, 0o1777);
    expect(statSync(stickyAncestor).mode & 0o7777).toBe(0o1777);
    setManifestComponentOwnerForTests((p) => (p === stickyAncestor || p === realpathSync.native(stickyAncestor) ? 0 : undefined));
    const stickyManifest = join(userDir, "mcp-clients.json");
    const ops = operations();
    const { entry } = await grantMcpClient({ ...params("sticky-accept"), manifestPath: stickyManifest }, { fetchImpl: ops.fetchImpl });
    expect(readMcpClientManifest(stickyManifest)).toEqual([entry]);
    expect([...ops.committed]).toEqual(["sticky-accept"]);
  });

  test.skipIf(process.platform === "win32" || typeof process.getuid !== "function")("POSIX: refuses a manifest directory owned by another user before any ops call or key write (#3329)", async () => {
    const foreignDir = join(root, "foreign-dir");
    mkdirSync(foreignDir, { mode: 0o700 });
    const currentUid = process.getuid!();
    let calls = 0;
    const fetchImpl = (async () => { calls++; return new Response("[]"); }) as unknown as typeof fetch;
    // Root may own what is on the way, but not the directory itself.
    for (const owner of currentUid === 0 ? [1] : [currentUid + 1, 0]) {
      setManifestComponentOwnerForTests((p) => (p === foreignDir || p === realpathSync.native(foreignDir) ? owner : undefined));
      await expect(
        grantMcpClient({ ...params("foreign-owner-refuse"), manifestPath: join(foreignDir, "mcp-clients.json") }, { fetchImpl }),
      ).rejects.toThrow(/is not owned by the current user/);
    }
    expect(calls).toBe(0);
    expect(existsSync(keysDir)).toBe(false);
  });

  test.skipIf(process.platform === "win32" || typeof process.getuid !== "function")("POSIX: accepts a symlinked ancestor owned by the current user and refuses one owned by another non-root user (#3329)", async () => {
    const realAncestor = join(root, "real-ancestor");
    const linkAncestor = join(root, "link-ancestor");
    mkdirSync(realAncestor, { mode: 0o700 });
    symlinkSync(realAncestor, linkAncestor);
    const customManifest = join(linkAncestor, "sub", "mcp-clients.json");

    const ops = operations();
    await grantMcpClient({ ...params("sym-ancestor-ok"), manifestPath: customManifest }, { fetchImpl: ops.fetchImpl });
    expect(readMcpClientManifest(customManifest).map((e) => e.name)).toEqual(["sym-ancestor-ok"]);

    const currentUid = process.getuid!();
    const resolvedLink = join(realpathSync.native(root), "link-ancestor");
    setManifestComponentOwnerForTests((p) => (p === resolvedLink ? currentUid + 1 : undefined));
    let calls = 0;
    const noFetch = (async () => { calls++; return new Response("[]"); }) as unknown as typeof fetch;
    await expect(
      grantMcpClient({ ...params("sym-ancestor-foreign"), manifestPath: customManifest }, { fetchImpl: noFetch }),
    ).rejects.toThrow(/has symbolic-link component .* owned by uid/);
    expect(calls).toBe(0);
  });

  test.skipIf(process.platform === "win32" || typeof process.getuid !== "function")("POSIX: grant write-time recheck refuses when a resolved-symlink ancestor becomes foreign during insert and rolls back (#3329)", async () => {
    const ops = operations();
    const realAncestor = join(root, "resolved-ancestor");
    const targetDir = join(realAncestor, "target");
    const linkAncestor = join(root, "via-link");
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    symlinkSync(realAncestor, linkAncestor);
    const customManifest = join(linkAncestor, "target", "mcp-clients.json");
    const resolvedRealAncestor = realpathSync.native(realAncestor);
    const currentUid = process.getuid!();

    // The administrator command sends through globalThis.fetch, not through fetchImpl.
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const res = await ops.fetchImpl(url as RequestInfo | URL, init);
      if (JSON.parse(String(init?.body)).op === "insertAgent") {
        setManifestComponentOwnerForTests((p) => (p === resolvedRealAncestor ? currentUid + 1 : undefined));
      }
      return res;
    }) as typeof fetch;

    await expect(
      grantMcpClient({ ...params("late-grant-refuse"), manifestPath: customManifest }, { fetchImpl: ops.fetchImpl }),
    ).rejects.toThrow(/has ancestor .* owned by uid/);
    expect(existsSync(customManifest)).toBe(false);
    expect(ops.deleted).toEqual(["late-grant-refuse"]);
    expect([...ops.committed]).toEqual([]);
  });

  test.skipIf(process.platform === "win32" || typeof process.getuid !== "function")("POSIX: refuses a final manifest directory that only others can write to (0757), without sticky bit, on grant and revoke (#3329)", async () => {
    const ops = await seed();
    const unsafeDir = join(root, "unsafe-final-0757");
    mkdirSync(unsafeDir, { mode: 0o700 });
    chmodSync(unsafeDir, 0o757);
    const unsafeManifest = join(unsafeDir, "mcp-clients.json");
    writeFileSync(unsafeManifest, ops.bytes, { mode: 0o600 });

    let calls = 0;
    const noFetch = (async () => { calls++; return new Response("[]"); }) as unknown as typeof fetch;
    await expect(
      grantMcpClient({ ...params("unsafe-final-grant"), manifestPath: unsafeManifest }, { fetchImpl: noFetch }),
    ).rejects.toThrow(`manifest directory ${unsafeDir} is group- or world-writable; remove group and world write from it (chmod go-w), then retry`);
    await expect(
      revokeMcpClient({ ...params("earlier-a"), manifestPath: unsafeManifest }, { fetchImpl: noFetch }),
    ).rejects.toThrow(`manifest directory ${unsafeDir} is group- or world-writable; remove group and world write from it (chmod go-w), then retry`);
    expect(calls).toBe(0);
    expect(existsSync(join(keysDir, "earlier-a.key"))).toBe(true);
  });

  test.skipIf(process.platform === "win32" || typeof process.getuid !== "function")("POSIX: refuses a sticky world-writable final manifest directory (01777) on grant and revoke (#3329)", async () => {
    const ops = await seed();
    const stickyDir = join(root, "sticky-final-1777");
    mkdirSync(stickyDir, { mode: 0o700 });
    chmodSync(stickyDir, 0o1777);
    const stickyManifest = join(stickyDir, "mcp-clients.json");
    writeFileSync(stickyManifest, ops.bytes, { mode: 0o600 });

    let calls = 0;
    const noFetch = (async () => { calls++; return new Response("[]"); }) as unknown as typeof fetch;
    await expect(
      grantMcpClient({ ...params("sticky-final-grant"), manifestPath: stickyManifest }, { fetchImpl: noFetch }),
    ).rejects.toThrow(`manifest directory ${stickyDir} is group- or world-writable; remove group and world write from it (chmod go-w), then retry`);
    await expect(
      revokeMcpClient({ ...params("earlier-a"), manifestPath: stickyManifest }, { fetchImpl: noFetch }),
    ).rejects.toThrow(`manifest directory ${stickyDir} is group- or world-writable; remove group and world write from it (chmod go-w), then retry`);
    expect(calls).toBe(0);
    expect(existsSync(join(keysDir, "earlier-a.key"))).toBe(true);
  });

  test.skipIf(process.platform === "win32" || typeof process.umask !== "function")("POSIX: grant into a fresh manifest directory under umask 0002 creates it as 0700 and succeeds (#3329)", async () => {
    const ops = operations();
    const freshDir = join(root, "fresh-umask-0002");
    const freshManifest = join(freshDir, "mcp-clients.json");
    const prevUmask = process.umask(0o002);
    try {
      await grantMcpClient({ ...params("umask-client"), manifestPath: freshManifest }, { fetchImpl: ops.fetchImpl });
      expect(statSync(freshDir).mode & 0o077).toBe(0);
      expect(readMcpClientManifest(freshManifest).map((e) => e.name)).toEqual(["umask-client"]);
    } finally {
      process.umask(prevUmask);
    }
  });

  test("CLI mcp revoke uses custom --manifest and refuses a non-directory parent before any command to the server (#3329)", async () => {
    const fileParent = join(root, "regular-parent-cli-revoke");
    writeFileSync(fileParent, "occupied");
    const customManifest = join(fileParent, "mcp-clients.json");

    let opsCalls = 0;
    const prevFetch = globalThis.fetch;
    const prevError = console.error;
    const prevExit = process.exit;
    const stderrLines: string[] = [];

    try {
      globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
        if (String(url).includes("/.well-known/oauth-authorization-server")) {
          return Response.json({
            issuer: "https://flair.example.test",
            token_endpoint: "https://flair.example.test/oauth/mcp/token",
            client_id_metadata_document_supported: true,
            token_endpoint_auth_methods_supported: ["none"],
          });
        }
        // The command proves its HTTP/operations pair with one configuration read.
        if (JSON.parse(String(init?.body)).operation === "get_configuration") {
          return Response.json({ http: { port: 8123 }, operationsApi: { network: { port: 19925 } } });
        }
        opsCalls++;
        return Response.json({ deleted_hashes: [], skipped_hashes: [] });
      }) as typeof fetch;
      setInstancePairOsReadsForTests({
        listeners: () => ({ kind: "listeners" as const, pids: [4242] }),
        birth: () => ({ kind: "birth" as const, id: "4242@100" }),
        commandLine: () => "node /tmp/x/node_modules/harper/dist/bin/harper.js",
      });
      console.error = (...args: unknown[]) => { stderrLines.push(args.map(String).join(" ")); };
      process.exit = ((code: number) => { throw new Error(`exit:${code}`); }) as typeof process.exit;

      const program = new Command();
      register(program);
      await expect(
        program.parseAsync([
          "node", "flair", "mcp", "revoke", "earlier-a",
          "--issuer", "https://flair.example.test",
          "--manifest", customManifest,
          "--admin-pass", "test-pass",
          "--ops-port", "19925",
        ]),
      ).rejects.toThrow("exit:1");
      expect(stderrLines.join("\n")).toContain(fileParent);
      expect(stderrLines.join("\n")).toContain("is not a directory");
      expect(opsCalls).toBe(0);
    } finally {
      setInstancePairOsReadsForTests(null);
      globalThis.fetch = prevFetch;
      console.error = prevError;
      process.exit = prevExit;
    }
  });
});
