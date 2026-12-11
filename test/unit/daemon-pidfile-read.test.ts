// flair#3370 slice 2a — the CLI's daemon-owner evidence reads hdb.pid as a
// small regular file holding a decimal pid, without waiting on a FIFO writer.
//
// Driven through gatherDaemonOwnerEvidence, the owner evidence that stop,
// adopt and doctor read, against real files in a scratch data directory.
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gatherDaemonOwnerEvidence } from "../../src/cli.ts";

const dirs: string[] = [];
function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "flair-pidfile-read-")));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const CLI_PATH = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));

describe("flair#3370 — the CLI's hdb.pid read", () => {
  test("a missing pidfile is absent and a decimal pid is present", () => {
    const dir = scratch();
    expect(gatherDaemonOwnerEvidence(dir).pidfile).toEqual({ kind: "absent" });
    writeFileSync(join(dir, "hdb.pid"), "4242\n");
    expect(gatherDaemonOwnerEvidence(dir).pidfile).toEqual({ kind: "present", pid: 4242 });
  });

  test("a symlinked pidfile is unreadable", () => {
    const dir = scratch();
    writeFileSync(join(dir, "pid-target.txt"), "4242\n");
    symlinkSync(join(dir, "pid-target.txt"), join(dir, "hdb.pid"));
    expect(gatherDaemonOwnerEvidence(dir).pidfile).toMatchObject({ kind: "unreadable" });
  });

  for (const text of ["0x1092", "4.242e3", "+4242"]) {
    test(`a pidfile holding ${text} (4242 as a JavaScript number) is unreadable`, () => {
      const dir = scratch();
      writeFileSync(join(dir, "hdb.pid"), `${text}\n`);
      const pidfile = gatherDaemonOwnerEvidence(dir).pidfile;
      expect(pidfile).toMatchObject({ kind: "unreadable" });
      expect((pidfile as { reason?: string }).reason).toContain("does not contain a valid pid");
    });
  }

  for (const text of ["0", "2147483648"]) {
    test(`a pidfile naming ${text}, outside 1..2147483647, is unreadable`, () => {
      const dir = scratch();
      writeFileSync(join(dir, "hdb.pid"), `${text}\n`);
      const pidfile = gatherDaemonOwnerEvidence(dir).pidfile;
      expect(pidfile).toMatchObject({ kind: "unreadable" });
      expect((pidfile as { reason?: string }).reason).toContain("does not contain a valid pid");
    });
  }

  test("a pidfile naming 1 or 2147483647 is present", () => {
    for (const pid of [1, 2147483647]) {
      const dir = scratch();
      writeFileSync(join(dir, "hdb.pid"), `${pid}\n`);
      expect(gatherDaemonOwnerEvidence(dir).pidfile).toEqual({ kind: "present", pid });
    }
  });

  test("a 32-byte pidfile is present and a 33-byte one is unreadable", () => {
    const at = scratch();
    writeFileSync(join(at, "hdb.pid"), `4242${" ".repeat(27)}\n`);
    expect(gatherDaemonOwnerEvidence(at).pidfile).toEqual({ kind: "present", pid: 4242 });
    const over = scratch();
    writeFileSync(join(over, "hdb.pid"), `4242${" ".repeat(28)}\n`);
    const pidfile = gatherDaemonOwnerEvidence(over).pidfile;
    expect(pidfile).toMatchObject({ kind: "unreadable" });
    expect((pidfile as { reason?: string }).reason).toContain("larger than 32 bytes");
  });

  test("a pidfile larger than 32 bytes is unreadable", () => {
    const dir = scratch();
    writeFileSync(join(dir, "hdb.pid"), `4242${" ".repeat(40)}\n`);
    const pidfile = gatherDaemonOwnerEvidence(dir).pidfile;
    expect(pidfile).toMatchObject({ kind: "unreadable" });
    expect((pidfile as { reason?: string }).reason).toContain("larger than 32 bytes");
  });

  test("a directory at hdb.pid is unreadable", () => {
    const dir = scratch();
    mkdirSync(join(dir, "hdb.pid"));
    const pidfile = gatherDaemonOwnerEvidence(dir).pidfile;
    expect(pidfile).toMatchObject({ kind: "unreadable" });
    expect((pidfile as { reason?: string }).reason).toContain("not a regular file");
  });

  test("a FIFO at hdb.pid is unreadable without blocking", () => {
    const dir = scratch();
    expect(spawnSync("mkfifo", [join(dir, "hdb.pid")]).status).toBe(0);
    const script = join(scratch(), "read-owner.ts");
    writeFileSync(
      script,
      `import { gatherDaemonOwnerEvidence } from ${JSON.stringify(CLI_PATH)};\n` +
        `console.log(JSON.stringify(gatherDaemonOwnerEvidence(${JSON.stringify(dir)}).pidfile));\n`,
    );
    // An open that waits for a FIFO writer never returns; the deadline ends the child instead of the test run.
    const run = spawnSync(process.execPath, [script], { encoding: "utf-8", timeout: 20_000 });
    expect(run.signal).toBeNull();
    expect(run.status).toBe(0);
    const pidfile = JSON.parse(run.stdout.trim().split("\n").pop() ?? "null");
    expect(pidfile).toMatchObject({ kind: "unreadable" });
    expect(pidfile.reason).toContain("not a regular file");
  }, 30_000);
});
