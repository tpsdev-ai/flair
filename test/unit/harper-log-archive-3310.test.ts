// flair#3310 — stopHarper archives a helper-owned local install's logs.
//
// A real temporary directory, no fs mocks: the destination does not exist when
// the stop starts, and the stop creates it before copying. The install root is
// gone afterwards, which is what makes the copy a copy-before-remove.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
});
