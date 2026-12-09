import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, fstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
  });

  test("successful grant and revoke publish the expected JSON with mode 0600", async () => {
    const ops = await seed();
    const before = statSync(manifestPath);
    let tempSeen = false;
    const { entry } = await grantMcpClient(params("next-client"), {
      fetchImpl: ops.fetchImpl,
      writeManifestData(fd, data) {
        const temps = readdirSync(root).filter(name => name.startsWith("mcp-clients.json.tmp-"));
        expect(temps).toHaveLength(1);
        expect(statSync(join(root, temps[0])).ino).toBe(fstatSync(fd).ino);
        expect(fstatSync(fd).mode & 0o777).toBe(0o600);
        expect(readFileSync(manifestPath)).toEqual(ops.bytes);
        tempSeen = true;
        writeFileSync(fd, data);
      },
    });
    expect(tempSeen).toBe(true);
    expect(readFileSync(manifestPath, "utf8")).toBe(JSON.stringify([...JSON.parse(ops.bytes.toString()), entry], null, 2) + "\n");
    expect(statSync(manifestPath).ino).not.toBe(before.ino);
    expect(statSync(manifestPath).mode & 0o777).toBe(0o600);
    expectNoTemp();
    await revokeMcpClient(params("next-client"), ops);
    expect(readFileSync(manifestPath)).toEqual(ops.bytes);
    expect(statSync(manifestPath).mode & 0o777).toBe(0o600);
    expectNoTemp();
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
});
