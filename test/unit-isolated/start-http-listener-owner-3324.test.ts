import { afterEach, expect, mock, test } from "bun:test";
import * as childProcess from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../helpers/temp-dir.ts";

const SPAWNED = 4242;
mock.module("node:child_process", () => ({
  ...childProcess,
  spawn: () => ({ pid: SPAWNED, unref() {}, exitCode: null, exitCodeSignal: null }),
}));

const { startFlairDirect } = await import("../../src/cli.ts");
const {
  setHttpListenerOwnerReadForTests,
  setHttpListenerOwnerConnectForTests,
} = await import("../../src/lib/http-listener-owner.ts");

const savedFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = savedFetch;
  setHttpListenerOwnerReadForTests(null);
  setHttpListenerOwnerConnectForTests(null);
});

function socketsOn(port: number, pid: number) {
  return { kind: "sockets" as const, sockets: [{ port, pid, address: "127.0.0.1", family: 4 as const }] };
}

test("startFlairDirect exits non-zero and names the foreign holder", async () => {
  const home = tempDir("owner");
  const dataDir = join(home, ".flair", "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const port = 19926;
  globalThis.fetch = (async () => new Response("", { status: 200 })) as unknown as typeof fetch;
  setHttpListenerOwnerReadForTests(() => socketsOn(port, 9999));
  setHttpListenerOwnerConnectForTests(async () => false);
  try {
    await expect(startFlairDirect(port, dataDir)).rejects.toThrow(
      `HTTP port ${port} is held by process 9999`,
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("startFlairDirect succeeds when the listener is the spawned pid", async () => {
  const home = tempDir("owner");
  const dataDir = join(home, ".flair", "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const port = 19927;
  globalThis.fetch = (async () => new Response("", { status: 200 })) as unknown as typeof fetch;
  setHttpListenerOwnerReadForTests(() => socketsOn(port, SPAWNED));
  setHttpListenerOwnerConnectForTests(async () => false);
  try {
    await expect(startFlairDirect(port, dataDir)).resolves.toBe(SPAWNED);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("startFlairDirect continues when the owner cannot be verified", async () => {
  const home = tempDir("owner");
  const dataDir = join(home, ".flair", "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const port = 19928;
  globalThis.fetch = (async () => new Response("", { status: 200 })) as unknown as typeof fetch;
  setHttpListenerOwnerReadForTests(() => ({
    kind: "unavailable",
    reason: "lsof does not exist",
    remedy: "install lsof",
  }));
  try {
    await expect(startFlairDirect(port, dataDir)).resolves.toBe(SPAWNED);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
