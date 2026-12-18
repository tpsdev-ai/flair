/**
 * doctor-http-listener-owner-3324.test.ts — flair#3324 slice 3a.
 *
 * The local doctor check reports who holds its probed HTTP port. It may only
 * treat a pid as this instance's own after the read-only helper proves the
 * data directory safe, `hdb.pid` and the sidecar agree, the process's start
 * time matches the sidecar's birth time, and the sidecar records the probed port. The
 * decision then follows the listener table and the tri-state TCP probe.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveExpectedHttpOwnerPid } from "../../src/cli.ts";
import { decideHttpListenerOwner, formatHolderCommand, HTTP_READINESS_DIAL, type ListenerProbe } from "../../src/lib/http-listener-owner.ts";
import { readProcessStartTimeMs } from "../../src/lib/process-start-time.ts";
import type { ListenerSocket, ListenerSocketsRead } from "../../src/lib/listener-table.ts";

const PORT = 19926;
const OWN = 4001;
const FOREIGN = 4002;

const scratch: string[] = [];
const children: ChildProcess[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

function liveProcess(): { pid: number; startTimeMs: number } {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  children.push(child);
  const pid = child.pid;
  if (pid === undefined) throw new Error("fixture process has no pid");
  const startTimeMs = readProcessStartTimeMs(pid);
  if (startTimeMs === null) throw new Error("fixture process has no readable start time");
  return { pid, startTimeMs };
}

function writeInstance(dir: string, instance: { pid: number; startTimeMs: number; port: number }): void {
  writeFileSync(join(dir, "hdb.pid"), `${instance.pid}\n`);
  writeFileSync(join(dir, "flair-daemon.json"), JSON.stringify({
    pid: instance.pid,
    startTimeMs: instance.startTimeMs,
    port: instance.port,
    flairVersion: "0.0.0-fixture",
  }));
}

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("flair#3324 — the read-only expected-pid helper", () => {
  test("a safe directory, agreeing pidfile and sidecar, a matching birth time and the probed port verify", () => {
    const dir = tempDir("flair-3324-pid-");
    const live = liveProcess();
    writeInstance(dir, { ...live, port: PORT });
    expect(resolveExpectedHttpOwnerPid(dir, PORT)).toEqual({ kind: "verified", pid: live.pid });
  });

  test("a stale birth time is unverified", () => {
    const dir = tempDir("flair-3324-pid-stale-");
    const live = liveProcess();
    writeInstance(dir, { ...live, startTimeMs: live.startTimeMs - 120_000, port: PORT });
    const result = resolveExpectedHttpOwnerPid(dir, PORT);
    expect(result.kind).toBe("unverified");
    if (result.kind === "unverified") expect(result.reason).toContain("started at");
  });

  test("a sidecar for another port is unverified", () => {
    const dir = tempDir("flair-3324-pid-port-");
    const live = liveProcess();
    writeInstance(dir, { ...live, port: PORT + 1 });
    const result = resolveExpectedHttpOwnerPid(dir, PORT);
    expect(result.kind).toBe("unverified");
    if (result.kind === "unverified") expect(result.reason).toContain(`HTTP port ${PORT + 1}`);
  });

  test("an unsafe data directory is unverified", () => {
    const real = tempDir("flair-3324-pid-real-");
    const live = liveProcess();
    writeInstance(real, { ...live, port: PORT });
    const link = join(tempDir("flair-3324-pid-link-"), "data");
    symlinkSync(real, link);
    const result = resolveExpectedHttpOwnerPid(link, PORT);
    expect(result.kind).toBe("unverified");
    if (result.kind === "unverified") expect(result.reason).toContain("symbolic link");
  });

  test("a missing sidecar is unverified", () => {
    const dir = tempDir("flair-3324-pid-nosidecar-");
    const live = liveProcess();
    writeFileSync(join(dir, "hdb.pid"), `${live.pid}\n`);
    const result = resolveExpectedHttpOwnerPid(dir, PORT);
    expect(result.kind).toBe("unverified");
    if (result.kind === "unverified") expect(result.reason).toContain("flair-daemon.json is absent");
  });

  test("a pidfile and sidecar naming different live processes are unverified", () => {
    const dir = tempDir("flair-3324-pid-disagree-");
    const pidfile = liveProcess();
    const sidecar = liveProcess();
    writeFileSync(join(dir, "hdb.pid"), `${pidfile.pid}\n`);
    writeFileSync(join(dir, "flair-daemon.json"), JSON.stringify({
      pid: sidecar.pid,
      startTimeMs: sidecar.startTimeMs,
      port: PORT,
      flairVersion: "0.0.0-fixture",
    }));
    const result = resolveExpectedHttpOwnerPid(dir, PORT);
    expect(result.kind).toBe("unverified");
    if (result.kind === "unverified") {
      expect(result.reason).toContain(`hdb.pid names pid ${pidfile.pid} but the sidecar records pid ${sidecar.pid}`);
    }
  });
});

function socket(port: number, pid: number, address = "127.0.0.1", family: 4 | 6 = 4): ListenerSocket {
  return { port, pid, address, family };
}

function table(sockets: ListenerSocket[]): () => ListenerSocketsRead {
  return () => ({ kind: "sockets", sockets });
}

const refused = async (): Promise<ListenerProbe> => "refused";
const unverified = async (): Promise<ListenerProbe> => "unverified";

describe("flair#3324 — the doctor owner decision", () => {
  test("the sole own pid is a pass", async () => {
    const verdict = await decideHttpListenerOwner({ port: PORT }, HTTP_READINESS_DIAL, OWN, { listeners: table([socket(PORT, OWN)]), connect: refused });
    expect(verdict).toEqual({ kind: "own", pid: OWN, foreign: [] });
  });

  test("a foreign holder alone names the holder pid", async () => {
    const verdict = await decideHttpListenerOwner({ port: PORT }, HTTP_READINESS_DIAL, OWN, { listeners: table([socket(PORT, FOREIGN)]), connect: refused });
    expect(verdict).toEqual({ kind: "foreign", port: PORT, holderPids: [FOREIGN], ownPid: OWN });
  });

  test("own plus a foreign listener reports the foreign socket", async () => {
    const verdict = await decideHttpListenerOwner({ port: PORT }, HTTP_READINESS_DIAL, OWN, {
      listeners: table([socket(PORT, OWN), socket(PORT, FOREIGN, "0.0.0.0")]),
      connect: refused,
    });
    expect(verdict.kind).toBe("own");
    if (verdict.kind === "own") expect(verdict.foreign).toEqual([socket(PORT, FOREIGN, "0.0.0.0")]);
  });

  test("an unreadable listener table is unavailable with the reader's reason and remedy", async () => {
    const verdict = await decideHttpListenerOwner({ port: PORT }, HTTP_READINESS_DIAL, OWN, {
      listeners: () => ({ kind: "unavailable", reason: "SENTINEL-3324-reader", remedy: "SENTINEL-3324-remedy" }),
    });
    expect(verdict.kind).toBe("unavailable");
    if (verdict.kind === "unavailable") {
      expect(verdict.reason).toContain("SENTINEL-3324-reader");
      expect(verdict.remedy).toContain("SENTINEL-3324-remedy");
    }
  });

  test("an unverified TCP probe with no socket on the port is unavailable", async () => {
    const verdict = await decideHttpListenerOwner({ port: PORT }, HTTP_READINESS_DIAL, OWN, { listeners: table([]), connect: unverified });
    expect(verdict.kind).toBe("unavailable");
  });

  test("an unknown own pid is unavailable, never a sole foreign holder", async () => {
    const verdict = await decideHttpListenerOwner({ port: PORT }, HTTP_READINESS_DIAL, null, { listeners: table([socket(PORT, FOREIGN)]), connect: refused });
    expect(verdict).toEqual({ kind: "unavailable", reason: expect.stringContaining("no pid is known"), remedy: expect.any(String) });
  });

  test("a holder command is bounded and terminal-safe", () => {
    const command = "\u001b[31mnode\u0000server.js\u001b[0m";
    const formatted = formatHolderCommand(command);
    expect(formatted).not.toContain("\u001b");
    expect(formatted.length).toBeLessThanOrEqual(120);
    expect(formatted).toContain("server.js");
  });
});
