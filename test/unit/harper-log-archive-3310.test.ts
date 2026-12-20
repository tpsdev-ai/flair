// flair#3310 — stopHarper archives a helper-owned local install's logs.
//
// A real temporary directory, no fs mocks: the destination does not exist when
// the stop starts, and the stop creates it before copying. The install root is
// gone afterwards, which is what makes the copy a copy-before-remove.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { HARPER_LOG_ARCHIVE_ENV, stopHarper } from "../helpers/harper-lifecycle.js";

const LOG = "harper startup line\n";
const HELPER = join(import.meta.dir, "..", "helpers", "harper-lifecycle.ts");

describe("flair#3310 — stopHarper log archive", () => {
  const roots: string[] = [];
  const previous = process.env[HARPER_LOG_ARCHIVE_ENV];

  afterEach(() => {
    if (previous === undefined) delete process.env[HARPER_LOG_ARCHIVE_ENV];
    else process.env[HARPER_LOG_ARCHIVE_ENV] = previous;
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  test("creates a missing destination and copies hdb.log before removing the install root", async () => {
    const root = mkdtempSync(join(tmpdir(), "flair-archive-3310-"));
    roots.push(root);
    const installDir = join(root, "install");
    mkdirSync(join(installDir, "log"), { recursive: true });
    writeFileSync(join(installDir, "log", "hdb.log"), LOG);
    const destination = join(root, "archive-not-yet-created");
    expect(existsSync(destination)).toBe(false);
    process.env[HARPER_LOG_ARCHIVE_ENV] = destination;

    // A helper-owned install whose process has already exited: no process.
    await stopHarper({ external: false, installDir, ownsInstallDir: true } as any);

    expect(readFileSync(join(destination, "install", "hdb.log"), "utf8")).toBe(LOG);
    expect(existsSync(installDir)).toBe(false);
  });

  test("a destination that is a regular file does not fail the stop", async () => {
    const root = mkdtempSync(join(tmpdir(), "flair-archive-3310-"));
    roots.push(root);
    const installDir = join(root, "install");
    mkdirSync(join(installDir, "log"), { recursive: true });
    writeFileSync(join(installDir, "log", "hdb.log"), LOG);
    const destination = join(root, "archive-is-a-file");
    writeFileSync(destination, "not a directory");
    process.env[HARPER_LOG_ARCHIVE_ENV] = destination;

    await stopHarper({ external: false, installDir, ownsInstallDir: true } as any);

    expect(readFileSync(destination, "utf8")).toBe("not a directory");
    expect(existsSync(installDir)).toBe(false);
  });

  test("archives worker stdout emitted during shutdown", async () => {
    const root = mkdtempSync(join(tmpdir(), "flair-archive-worker-"));
    roots.push(root);
    const installDir = join(root, "install");
    mkdirSync(installDir);
    const destination = join(root, "archive");
    process.env[HARPER_LOG_ARCHIVE_ENV] = destination;
    const child = spawn("node", ["-e", `
      const { Worker } = require("node:worker_threads");
      const worker = new Worker(\`
        const { parentPort } = require("node:worker_threads");
        parentPort.on("message", () => {
          process.stdout.write("worker shutdown evidence\\\\n", () => parentPort.postMessage("flushed"));
        });
        parentPort.postMessage("ready");
      \`, { eval: true });
      worker.on("message", message => {
        if (message === "ready") process.stdout.write("ready\\n");
        else worker.terminate().then(() => process.exit(0));
      });
      process.on("SIGTERM", () => worker.postMessage("flush"));
    `], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk.toString(); });
    child.stderr.on("data", chunk => { output += chunk.toString(); });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("worker did not become ready")), 3000);
        child.stdout.on("data", () => {
          if (output.includes("ready\n")) { clearTimeout(timer); resolve(); }
        });
        child.once("error", reject);
      });
      await stopHarper({ external: false, installDir, ownsInstallDir: true, process: child, getLog: () => output } as any);
      expect(readFileSync(join(destination, "install", "process-output.log"), "utf8"))
        .toContain("worker shutdown evidence\n");
      expect(existsSync(installDir)).toBe(false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  });

  test("drains pipe data delivered after process exit before taking the output snapshot", async () => {
    const root = mkdtempSync(join(tmpdir(), "flair-archive-drain-"));
    roots.push(root);
    const installDir = join(root, "install");
    mkdirSync(installDir);
    process.env[HARPER_LOG_ARCHIVE_ENV] = join(root, "archive");
    const stdout = new PassThrough(), stderr = new PassThrough();
    let output = "";
    stdout.on("data", chunk => { output += chunk.toString(); });
    stderr.resume();
    const processStub = Object.assign(new EventEmitter(), {
      exitCode: null as number | null, signalCode: null, stdout, stderr,
      kill() {
        if (this.exitCode !== null) return;
        queueMicrotask(() => { this.exitCode = 0; processStub.emit("exit", 0); });
        setImmediate(() => { stdout.end("late worker evidence\n"); stderr.end(); });
      },
    });
    await stopHarper({ external: false, installDir, ownsInstallDir: true, process: processStub, getLog: () => output } as any);
    expect(readFileSync(join(root, "archive", "install", "process-output.log"), "utf8"))
      .toBe("late worker evidence\n");
  });

  test("archiveHarperLogs creates the destination before it copies", () => {
    // fs.cp creates missing parents on this runtime, so the real-directory test
    // cannot tell whether mkdir ran. Pin the helper's own order: mkdir first.
    const text = readFileSync(HELPER, "utf8");
    const start = text.indexOf("async function archiveHarperLogs");
    expect(start).toBeGreaterThan(-1);
    const body = text.slice(start, text.indexOf("\n}", start));
    const mkdirAt = body.indexOf("mkdir(destination");
    const cpAt = body.indexOf("cp(source");
    expect(mkdirAt, "archiveHarperLogs does not create the destination").toBeGreaterThan(-1);
    expect(cpAt, "archiveHarperLogs does not copy the source").toBeGreaterThan(-1);
    expect(mkdirAt, "copy runs before the destination is created").toBeLessThan(cpAt);
  });

  test("flair#3334 — stopHarper bounds the wait on a slow log archive and reserves time to remove a removable installDir", async () => {
    const root = mkdtempSync(join(tmpdir(), "flair-archive-budget-3334-"));
    roots.push(root);
    const installDir = join(root, "install");
    mkdirSync(join(installDir, "log"), { recursive: true });
    writeFileSync(join(installDir, "log", "hdb.log"), LOG);
    process.env[HARPER_LOG_ARCHIVE_ENV] = join(root, "archive");

    let archiveCalls = 0;
    const started = Date.now();
    await stopHarper(
      { external: false, installDir, ownsInstallDir: true } as any,
      {
        timeoutMs: 1000,
        archiveLogs: () => {
          archiveCalls += 1;
          return new Promise(() => {}); // hangs forever
        },
      },
    );
    const elapsed = Date.now() - started;

    expect(archiveCalls).toBe(1);
    expect(existsSync(installDir)).toBe(false);
    expect(elapsed).toBeLessThan(1000);
  });
});
