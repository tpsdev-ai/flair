import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, fsyncSync, fstatSync, lstatSync, mkdtempSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { grantMcpClient, readMcpClientManifest, revokeMcpClient } from "../../src/cli.ts";
import { nodeBin } from "../helpers/node-runtime.ts";
import type { McpClientManifestEntry } from "../../src/commands/mcp.ts";

let root: string;
let manifestPath: string;
let keysDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "flair-manifest-3211-"));
  manifestPath = join(root, "mcp-clients.json");
  keysDir = join(root, "keys");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function params(name: string) {
  return { name, keysDir, manifestPath, issuer: "https://flair.example.test", opsPortOrUrl: 19925, adminUser: "admin", adminPass: "test-pass" };
}

function operations() {
  const committed = new Set<string>();
  const deleted: string[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    if (body.operation === "insert") {
      const ids = body.records.map((record: { id: string }) => record.id);
      ids.forEach((id: string) => committed.add(id));
      return Response.json({ inserted_hashes: ids, skipped_hashes: [] });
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
    expect((await revokeMcpClient(params(name), { fetchImpl })).name).toBe(name);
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

  test("concurrent grantMcpClient calls serialize manifest updates so neither entry is lost (#3329)", async () => {
    const ops = operations();
    await Promise.all([
      grantMcpClient(params("client-one"), { fetchImpl: ops.fetchImpl }),
      grantMcpClient(params("client-two"), { fetchImpl: ops.fetchImpl }),
    ]);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Array<{ name: string }>;
    expect(manifest.map((e) => e.name).sort()).toEqual(["client-one", "client-two"]);
    expect(existsSync(`${manifestPath}.lock`)).toBe(false);
  });

  test.skipIf(process.platform === "win32")("refuses a symlinked manifest parent directory before writing (#3329)", async () => {
    const ops = operations();
    const realParent = join(root, "real-manifest-dir");
    const linkParent = join(root, "link-manifest-dir");
    mkdirSync(realParent, { recursive: true, mode: 0o700 });
    symlinkSync(realParent, linkParent);
    await expect(
      grantMcpClient({ ...params("symlink-client"), manifestPath: join(linkParent, "mcp-clients.json") }, { fetchImpl: ops.fetchImpl }),
    ).rejects.toThrow(/symlink/i);
    expect(existsSync(join(realParent, "mcp-clients.json"))).toBe(false);
  });

  test.skipIf(process.platform === "win32")("enforces 0600 on the manifest even under a restrictive umask (#3329)", async () => {
    const ops = operations();
    mkdirSync(keysDir, { recursive: true, mode: 0o700 });
    const previousUmask = process.umask(0o177);
    try {
      await grantMcpClient(params("umask-client"), { fetchImpl: ops.fetchImpl });
      expect(statSync(manifestPath).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(previousUmask);
    }
  });
});
