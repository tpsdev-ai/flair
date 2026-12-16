/**
 * launchd-plist-pass-file.test.ts — the secret-free / pass-file mode of
 * buildLaunchdPlist (flair#1573 slice a).
 *
 * The inline plist embeds HDB_ADMIN_PASSWORD as a <string>; a pass-file plist
 * must NOT. Instead its ProgramArguments point at the product launcher, which
 * reads the password from a 0600 file at start time. This file pins the four
 * secret assertions the adjudication made hard requirements:
 *
 *   1. no inline secret — `grep HDB_ADMIN_PASSWORD` on a pass-file plist fails;
 *   2. ProgramArguments point at the launcher, which reads a 0600 file;
 *   3. the plist is written ATOMICALLY (temp in the same dir -> rename);
 *   4. the admin-pass file is 0600.
 *
 * SAFETY: buildLaunchdPlist() is a pure function and the write helpers target
 * a temp dir — nothing here touches ~/Library/LaunchAgents, runs launchctl, or
 * reads a real plist. Fixtures use placeholder credentials only.
 */

import { shellScript } from "../helpers/shell-script.ts";
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  statSync,
  chmodSync,
  existsSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  buildLaunchdPlist,
  writeFileAtomic,
  writeAdminPassFile,
  launchdLauncherPath,
  type LaunchdPlistOptions,
} from "../../src/cli.ts";
import { readSecretFileSecure } from "../../src/lib/auth-resolve.ts";

let tmp: string;
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), "flair-pass-file-")); });
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

/** Placeholder values only — never a real credential. */
function opts(over: Partial<LaunchdPlistOptions> = {}): LaunchdPlistOptions {
  return {
    label: "ai.tpsdev.flair.deadbeef",
    execPath: "/usr/local/bin/node",
    harperBinPath: "/opt/flair/harper.js",
    workingDirectory: "/opt/flair",
    dataDir: "/Users/example/.flair/data",
    modelsDir: "/Users/example/.flair/data/models",
    setConfig: JSON.stringify({ rootPath: "/Users/example/.flair/data", http: { port: 9926 } }),
    adminUser: "admin",
    httpPort: 9926,
    opsNetworkPort: "9925",
    passFile: {
      launcher: "/opt/flair/templates/launchd/start-flair-with-admin-pass.sh",
      adminPassFile: "/Users/example/.flair/admin-pass",
      home: "/Users/example",
      path: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    },
    ...over,
  };
}

function passFileOpts(over: Partial<LaunchdPlistOptions> = {}): LaunchdPlistOptions {
  return opts(over);
}

// Compile-time pin (flair#1693). `passFile` is REQUIRED on LaunchdPlistOptions,
// so the inline plist `flair init` used to write (node + harper.js + `run .`,
// HDB_ADMIN_PASSWORD in EnvironmentVariables) cannot be constructed at all.
// Evaluated by `tsc -p tsconfig.test.check.json`; if passFile is ever made
// optional again, this unused @ts-expect-error fails CI.
// @ts-expect-error passFile is required: an inline plist is unconstructable
const _inlinePlist: LaunchdPlistOptions = {
  label: "ai.tpsdev.flair.deadbeef",
  execPath: "/usr/local/bin/node",
  harperBinPath: "/opt/flair/harper.js",
  workingDirectory: "/opt/flair",
  dataDir: "/Users/example/.flair/data",
  modelsDir: "/Users/example/.flair/data/models",
  setConfig: JSON.stringify({ rootPath: "/Users/example/.flair/data", http: { port: 9926 } }),
  adminUser: "admin",
  httpPort: 9926,
  opsNetworkPort: "9925",
};
void _inlinePlist;

/** Parse a plist with Python's stdlib plistlib (raises on a malformed document). */
function parsePlist(plistText: string): any {
  const path = join(tmp, "probe.plist");
  writeFileSync(path, plistText);
  const dump = "import plistlib,json,sys;json.dump(plistlib.load(open(sys.argv[1],'rb')),sys.stdout)";
  const json = execFileSync("python3", ["-c", dump, path], { env: { ...process.env, FLAIR_TEST_ALLOW_BUN_HARPER: "exercise launchd-plist-pass-file process fixture arguments" }, encoding: "utf-8", stdio: "pipe" });
  return JSON.parse(json);
}

describe("buildLaunchdPlist — pass-file mode", () => {
  test("does NOT embed HDB_ADMIN_PASSWORD inline (grep must fail)", () => {
    const plist = buildLaunchdPlist(passFileOpts());
    expect(plist).not.toContain("HDB_ADMIN_PASSWORD");
    // The literal grep the adjudication named, against the on-disk bytes.
    const path = join(tmp, "pass-file.plist");
    writeFileSync(path, plist);
    const bytes = readFileSync(path, "utf-8");
    expect(bytes).not.toMatch(/HDB_ADMIN_PASSWORD/);
  });

  test("ProgramArguments point at the launcher, then the 0600 admin-pass file, then node + harper", () => {
    const plist = buildLaunchdPlist(passFileOpts());
    const parsed = parsePlist(plist);
    expect(parsed.ProgramArguments).toEqual([
      "/opt/flair/templates/launchd/start-flair-with-admin-pass.sh",
      "/Users/example/.flair/admin-pass",
      "/usr/local/bin/node",
      "/opt/flair/harper.js",
    ]);
  });

  test("keeps HDB_ADMIN_USERNAME (not a secret) and adds HOME + PATH", () => {
    const parsed = parsePlist(buildLaunchdPlist(passFileOpts()));
    expect(parsed.EnvironmentVariables.HDB_ADMIN_USERNAME).toBe("admin");
    expect(parsed.EnvironmentVariables.HOME).toBe("/Users/example");
    expect(parsed.EnvironmentVariables.PATH).toBe("/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin");
    expect(parsed.EnvironmentVariables.HDB_ADMIN_PASSWORD).toBeUndefined();
  });

  test("still escapes the launcher and admin-pass-file paths", () => {
    const hostile = `a&b<c>d"e'f`;
    const plist = buildLaunchdPlist(passFileOpts({
      passFile: {
        launcher: `/opt/${hostile}/launcher.sh`,
        adminPassFile: `/Users/${hostile}/admin-pass`,
        home: `/Users/${hostile}`,
        path: `/bin:${hostile}`,
      },
    }));
    const parsed = parsePlist(plist);
    expect(parsed.ProgramArguments[0]).toBe(`/opt/${hostile}/launcher.sh`);
    expect(parsed.ProgramArguments[1]).toBe(`/Users/${hostile}/admin-pass`);
    expect(parsed.EnvironmentVariables.HOME).toBe(`/Users/${hostile}`);
  });

  test("Umask 077 so Harper bind()s the ops socket owner-only (flair#1701)", () => {
    // Darwin #1704: chmod on a listening AF_UNIX socket does not persist
    // 0600 (9413a80 / b381b5b / b1032d3 all left 0755). bind() uses
    // 0777 & ~umask; launchd Umask 077 (decimal 63) yields 0700, which
    // doctor classify treats as default-clean.
    const plist = buildLaunchdPlist(passFileOpts());
    expect(plist).toMatch(/<key>Umask<\/key>\s*<integer>63<\/integer>/);
    expect(parsePlist(plist).Umask).toBe(63);
  });

  test("inline mode is GONE: buildLaunchdPlist always uses the pass-file launcher", () => {
    // There is no inline branch to reach (flair#1693). The default `opts()`
    // carries a pass file and the output must be the launcher shape, never the
    // old [node, harper.js, run, .] argv.
    const parsed = parsePlist(buildLaunchdPlist(opts()));
    expect(parsed.ProgramArguments[0]).toContain("start-flair-with-admin-pass.sh");
    expect(parsed.ProgramArguments).not.toEqual(["/usr/local/bin/node", "/opt/flair/harper.js", "run", "."]);
    expect(parsed.EnvironmentVariables.HDB_ADMIN_PASSWORD).toBeUndefined();
  });
});

describe("writeFileAtomic", () => {
  test("writes the content and leaves no temp file behind", () => {
    const path = join(tmp, "sub", "target.plist");
    writeFileAtomic(path, "hello", 0o644);
    expect(readFileSync(path, "utf-8")).toBe("hello");
    // No `.target.plist.*.tmp` sibling survives the rename.
    const leftovers = readdirSync(join(tmp, "sub")).filter((f) => f.includes(".tmp"));
    expect(leftovers).toEqual([]);
  });

  test("applies the requested mode to the final file", () => {
    const path = join(tmp, "secret.txt");
    writeFileAtomic(path, "s3cret", 0o600);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("overwrites an existing file atomically", () => {
    const path = join(tmp, "target.plist");
    writeFileSync(path, "old");
    writeFileAtomic(path, "new", 0o644);
    expect(readFileSync(path, "utf-8")).toBe("new");
  });
});

describe("writeAdminPassFile", () => {
  test("writes the admin-pass file with mode 0600", () => {
    const path = join(tmp, "admin-pass");
    writeAdminPassFile(path, "PLACEHOLDER-password\n");
    expect(readFileSync(path, "utf-8")).toBe("PLACEHOLDER-password\n");
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("output passes readSecretFileSecure — the write primitive and the launcher's read gate agree", () => {
    // flair#1685 hardening: adoption writes this file, then the launcher reads
    // it. The two halves of that contract must be tested against each other,
    // or adoption can write a file the launcher refuses (mode drift).
    const path = join(tmp, "admin-pass");
    writeAdminPassFile(path, "PLACEHOLDER-password\n");
    expect(readSecretFileSecure(path, "--admin-pass-file")).toBe("PLACEHOLDER-password");
  });
});

describe("launchdLauncherPath", () => {
  test("resolves to templates/launchd/start-flair-with-admin-pass.sh under the package root", () => {
    expect(launchdLauncherPath("/opt/flair")).toBe(
      "/opt/flair/templates/launchd/start-flair-with-admin-pass.sh",
    );
  });
});

describe("launcher script — non-interactive start", () => {
  const LAUNCHER = join(import.meta.dir, "../../templates/launchd/start-flair-with-admin-pass.sh");

  test("reads the 0600 admin-pass file, injects HDB_ADMIN_PASSWORD, and execs node run .", () => {
    // A fake `node` that reports the env it was exec'd with and its argv.
    const fakeNode = join(tmp, "fake-node");
    writeFileSync(fakeNode, "#!/bin/sh\necho \"PASS=$HDB_ADMIN_PASSWORD\"\necho \"ARGS=$*\"\n");
    chmodSync(fakeNode, 0o755);

    const adminPassFile = join(tmp, "admin-pass");
    writeFileSync(adminPassFile, "PLACEHOLDER-password\n");
    chmodSync(adminPassFile, 0o600);

    const out = execFileSync("sh", [LAUNCHER, adminPassFile, fakeNode, "/opt/flair/harper.js"], { env: { ...process.env, FLAIR_TEST_ALLOW_BUN_HARPER: "exercise launchd-plist-pass-file process fixture arguments" },
      encoding: "utf-8",
    });
    expect(out).toContain("PASS=PLACEHOLDER-password");
    expect(out).toContain("ARGS=/opt/flair/harper.js run .");
  });

  test("starts Harper with THREADS_DEBUG=false and no DEV_MODE, dropping inherited values", () => {
    const fakeNode = join(tmp, "fake-node-env");
    writeFileSync(fakeNode, '#!/bin/sh\necho "THREADS_DEBUG=${THREADS_DEBUG-unset}"\necho "DEV_MODE=${DEV_MODE-unset}"\n');
    chmodSync(fakeNode, 0o755);

    const adminPassFile = join(tmp, "admin-pass-env");
    writeFileSync(adminPassFile, "PLACEHOLDER-password\n");
    chmodSync(adminPassFile, 0o600);

    const out = execFileSync("sh", [LAUNCHER, adminPassFile, fakeNode, "/opt/flair/harper.js"], {
      env: {
        ...process.env,
        THREADS_DEBUG: "true",
        DEV_MODE: "true",
        FLAIR_TEST_ALLOW_BUN_HARPER: "exercise launchd-plist-pass-file process fixture arguments",
      },
      encoding: "utf-8",
      timeout: 10_000,
    });
    expect(out).toContain("THREADS_DEBUG=false");
    expect(out).toContain("DEV_MODE=unset");

    // The launcher must export its own value, not only override an inherited
    // one: with THREADS_DEBUG absent from its environment, the child still
    // sees false.
    const outUnset = execFileSync("sh", [LAUNCHER, adminPassFile, fakeNode, "/opt/flair/harper.js"], {
      env: {
        ...process.env,
        THREADS_DEBUG: undefined,
        DEV_MODE: "true",
        FLAIR_TEST_ALLOW_BUN_HARPER: "exercise launchd-plist-pass-file process fixture arguments",
      },
      encoding: "utf-8",
      timeout: 10_000,
    });
    expect(outUnset).toContain("THREADS_DEBUG=false");
    expect(outUnset).toContain("DEV_MODE=unset");
  });

  test("fails loud when the admin-pass file is missing", () => {
    const fakeNode = join(tmp, "fake-node");
    writeFileSync(fakeNode, "#!/bin/sh\nexit 0\n");
    chmodSync(fakeNode, 0o755);
    expect(() =>
      execFileSync("sh", [LAUNCHER, join(tmp, "nope"), fakeNode, "/opt/flair/harper.js"], { env: { ...process.env, FLAIR_TEST_ALLOW_BUN_HARPER: "exercise launchd-plist-pass-file process fixture arguments" }, stdio: "pipe" }),
    ).toThrow();
  });

  test("fails loud when the admin-pass file is empty", () => {
    const fakeNode = join(tmp, "fake-node");
    writeFileSync(fakeNode, "#!/bin/sh\nexit 0\n");
    chmodSync(fakeNode, 0o755);
    const empty = join(tmp, "empty");
    writeFileSync(empty, "");
    expect(() =>
      execFileSync("sh", [LAUNCHER, empty, fakeNode, "/opt/flair/harper.js"], { env: { ...process.env, FLAIR_TEST_ALLOW_BUN_HARPER: "exercise launchd-plist-pass-file process fixture arguments" }, stdio: "pipe" }),
    ).toThrow();
  });

  test("refuses a 0644 admin-pass file (mode drift — the fail-open gap)", () => {
    // The launcher must re-verify 0600 at READ time, not trust the init-time
    // mode. A file that drifted to 0644 leaks the secret to any reader on the
    // host; the launcher must refuse it rather than read it.
    const fakeNode = join(tmp, "fake-node");
    writeFileSync(fakeNode, "#!/bin/sh\nexit 0\n");
    chmodSync(fakeNode, 0o755);
    const drifted = join(tmp, "drifted");
    writeFileSync(drifted, "PLACEHOLDER-password\n");
    chmodSync(drifted, 0o644);
    expect(() =>
      execFileSync("sh", [LAUNCHER, drifted, fakeNode, "/opt/flair/harper.js"], { env: { ...process.env, FLAIR_TEST_ALLOW_BUN_HARPER: "exercise launchd-plist-pass-file process fixture arguments" }, stdio: "pipe" }),
    ).toThrow();
  });

  test("refuses a 0660 admin-pass file (group-readable)", () => {
    const fakeNode = join(tmp, "fake-node");
    writeFileSync(fakeNode, "#!/bin/sh\nexit 0\n");
    chmodSync(fakeNode, 0o755);
    const groupReadable = join(tmp, "group-readable");
    writeFileSync(groupReadable, "PLACEHOLDER-password\n");
    chmodSync(groupReadable, 0o660);
    expect(() =>
      execFileSync("sh", [LAUNCHER, groupReadable, fakeNode, "/opt/flair/harper.js"], { env: { ...process.env, FLAIR_TEST_ALLOW_BUN_HARPER: "exercise launchd-plist-pass-file process fixture arguments" }, stdio: "pipe" }),
    ).toThrow();
  });

  test("refuses a non-readable admin-pass file", () => {
    const fakeNode = join(tmp, "fake-node");
    writeFileSync(fakeNode, "#!/bin/sh\nexit 0\n");
    chmodSync(fakeNode, 0o755);
    const unreadable = join(tmp, "unreadable");
    writeFileSync(unreadable, "PLACEHOLDER-password\n");
    chmodSync(unreadable, 0o000);
    expect(() =>
      execFileSync("sh", [LAUNCHER, unreadable, fakeNode, "/opt/flair/harper.js"], { env: { ...process.env, FLAIR_TEST_ALLOW_BUN_HARPER: "exercise launchd-plist-pass-file process fixture arguments" }, stdio: "pipe" }),
    ).toThrow();
  });
});

// flair#2040 / flair#2056: when launchd starts the job (RunAtLoad at a console
// login, or a KeepAlive retry) while a DIRECT process already serves the same
// data directory, the launcher must not start a second Harper on it. It refuses
// only when hdb.pid names a live process whose command line, as ps reports
// it, is node or bun followed by a Harper entry path; no flair-daemon sidecar
// is required (see test/unit/launcher-pid-identity-2056.test.ts). Harper's own
// hdb.pid check would refuse too, but only after loading its config and
// applying HARPER_SET_CONFIG to the data directory. Platform-independent: plain
// sh.
describe("launcher script — never a second instance on a served data directory (flair#2040)", () => {
  const LAUNCHER = join(import.meta.dir, "../../templates/launchd/start-flair-with-admin-pass.sh");

  function fixture(): { fakeNode: string; adminPassFile: string; rootPath: string; marker: string } {
    const marker = join(tmp, "node-was-execd");
    const fakeNode = join(tmp, "fake-node");
    writeFileSync(fakeNode, `#!/bin/sh\necho "$$" > "${marker}"\n`);
    chmodSync(fakeNode, 0o755);
    const adminPassFile = join(tmp, "admin-pass");
    writeFileSync(adminPassFile, "PLACEHOLDER-password\n");
    chmodSync(adminPassFile, 0o600);
    const rootPath = join(tmp, "data");
    mkdirSync(rootPath, { recursive: true });
    return { fakeNode, adminPassFile, rootPath, marker };
  }

  function launch(f: ReturnType<typeof fixture>) {
    return spawnSync("sh", [LAUNCHER, f.adminPassFile, f.fakeNode, "/opt/flair/harper.js"], {
      encoding: "utf-8",
      env: { ...({ PATH: process.env.PATH ?? "/usr/bin:/bin", ROOTPATH: f.rootPath }), FLAIR_TEST_ALLOW_BUN_HARPER: "exercise launchd-plist-pass-file process fixture arguments" },
    });
  }

  test("hdb.pid names a LIVE process whose command line is not Harper-shaped (flair#2056) -> the launcher execs the fake node", async () => {
    const f = fixture();
    // A live process this test owns, `sleep 60`: its command line is not node
    // or bun followed by a Harper entry path, so the launcher does not refuse
    // and execs the fake node. See test/unit/launcher-pid-identity-2056.test.ts
    // for the refusal of a Harper-shaped process. (Not this test runner's own
    // pid: a runner given several test files can have `harper` in its command
    // line, which the launcher treats as possibly this instance, flair#2697.)
    const sleeper = spawn("sleep", ["60"], { stdio: "ignore" });
    const pid = sleeper.pid as number;
    try {
      for (let i = 0; i < 100; i++) {
        const line = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf-8", timeout: 5_000 }).stdout.trim();
        if (line.startsWith("sleep")) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      writeFileSync(join(f.rootPath, "hdb.pid"), String(pid));
      const r = launch(f);
      expect(r.status).toBe(0);
      expect(existsSync(f.marker)).toBe(true);
      // flair#2697: the pid file is moved aside, content unchanged, so Harper's
      // own hdb.pid check does not refuse on the live, unrelated pid.
      expect(existsSync(join(f.rootPath, "hdb.pid"))).toBe(false);
      const stale = readdirSync(f.rootPath).filter((n) => n.startsWith("hdb.pid.stale-"));
      expect(stale.length).toBe(1);
      expect(readFileSync(join(f.rootPath, stale[0]), "utf-8")).toBe(String(pid));
    } finally {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
  });

  test("CONTROL: hdb.pid names a DEAD process -> the launcher starts Harper as before", () => {
    const f = fixture();
    const dead = spawnSync("sh", [shellScript("echo $$")], { env: { ...process.env, FLAIR_TEST_ALLOW_BUN_HARPER: "exercise launchd-plist-pass-file process fixture arguments" }, encoding: "utf-8" }).stdout.trim();
    writeFileSync(join(f.rootPath, "hdb.pid"), dead);
    const r = launch(f);
    expect(r.status).toBe(0);
    expect(existsSync(f.marker)).toBe(true);
  });

  test("CONTROL: no hdb.pid -> the launcher starts Harper", () => {
    const f = fixture();
    const r = launch(f);
    expect(r.status).toBe(0);
    expect(existsSync(f.marker)).toBe(true);
  });

  test("CONTROL: hdb.pid naming pid 1 is no evidence (mirrors Harper's getHdbPid) -> starts", () => {
    const f = fixture();
    writeFileSync(join(f.rootPath, "hdb.pid"), "1");
    const r = launch(f);
    expect(r.status).toBe(0);
    expect(existsSync(f.marker)).toBe(true);
  });
});
