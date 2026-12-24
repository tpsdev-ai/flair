// mac-tests-scope.mjs: which pull requests build the macOS unit tests here, and
// which leave them to the push to main after the merge.

import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ROOT } from "../../scripts/ci/lane-shards.mjs";
import { decide } from "../../scripts/ci/mac-tests-scope.mjs";
import { tempDir } from "../helpers/temp-dir.ts";

const SCRIPT = join(ROOT, "scripts", "ci", "mac-tests-scope.mjs");

type ChangedFile = { path: string; texts?: string[] };
const file = (path: string, texts: string[] = ["plain\n"]): ChangedFile => ({ path, texts });
const answer = (files: ChangedFile[]): string => decide({ headBranch: "feature/x", diff: { ok: true, files } });

describe("mac-tests-scope decide()", () => {
  test("main for a plain change", () => {
    expect(answer([file("src/plain.ts"), file("docs/guide.md", ["no words here\n"])])).toBe("main");
  });

  test("main for a .md whose text names macOS", () => {
    expect(answer([file("docs/guide.md", ["how the darwin build works\n"])])).toBe("main");
  });

  test("here on a release branch", () => {
    expect(decide({ headBranch: "release/v0.64.0", diff: { ok: true, files: [file("src/plain.ts")] } })).toBe("here");
  });

  for (const path of [
    "src/launchd-thing.ts",
    "src/launchctl-thing.ts",
    "src/darwin-thing.ts",
    "src/agent.plist",
    "src/macos-thing.ts",
    ".github/workflows/test.yml",
    "scripts/ci/mac-tests-scope.mjs",
    "package.json",
    "bun.lock",
    "scripts/check-darwin-gated-tests.mjs",
    "test/unit/wait-for-harper.test.ts",
    "test/integration/using-flair-seed-2141.test.ts",
    "test/integration/using-flair-seed-reserved-2141.test.ts",
  ]) {
    test(`here for the path ${path}`, () => {
      expect(answer([file(path, ["plain\n"])])).toBe("here");
    });
  }

  test("here for a macOS word in a changed file's text", () => {
    expect(answer([file("src/plain.ts", ["plain\n", "uses launchctl\n"])])).toBe("here");
    expect(answer([file("src/plain.ts", ["plain\n", "runs on macOS\n"])])).toBe("here");
  });

  test("here for a text with a NUL byte", () => {
    expect(answer([file("src/plain.txt", [Buffer.from("launchctl", "utf16le").toString("utf8")])])).toBe("here");
  });

  test("here for a deleted macOS file", () => {
    expect(answer([file("src/launchd-thing.ts", ["plain\n"])])).toBe("here");
  });

  test("here when a changed file's text was not read", () => {
    expect(answer([{ path: "src/plain.ts" }])).toBe("here");
    expect(answer([{ path: "src/plain.ts", texts: [] }])).toBe("here");
  });

  test("here for an empty diff", () => {
    expect(answer([])).toBe("here");
  });

  test("here when the diff could not be read", () => {
    expect(decide({ headBranch: "feature/x", diff: { ok: false, files: [file("src/plain.ts")] } })).toBe("here");
  });
});

// The real script against a small temporary repository: git reads the diff and
// each file's whole text, and the answer goes to $GITHUB_OUTPUT.
function fixture() {
  const root = tempDir("flair-mac-scope-");
  const repo = join(root, "repo");
  mkdirSync(repo);
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
  });
  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8", env }).trim();
  const write = (rel: string, body: string): void => {
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    writeFileSync(join(repo, rel), body);
  };
  const commit = (message: string): void => {
    git("add", "-A");
    git("commit", "-qm", message);
  };
  git("init", "-q", "-b", "main");
  write("src/launchd-thing.ts", "export const a = 1;\n");
  write("src/plain.ts", "line one\nline two\n");
  write("src/notes.txt", "line one\ndarwin lives here\n");
  commit("base");
  const base = git("rev-parse", "HEAD");
  return {
    root,
    repo,
    base,
    git,
    write,
    commit,
    run: (extra: Record<string, string | undefined> = {}) => {
      const output = join(root, "out.txt");
      writeFileSync(output, "");
      const result = spawnSync("node", [SCRIPT], {
        cwd: repo,
        encoding: "utf8",
        timeout: 60_000,
        // GITHUB_HEAD_REF is `release/v*` when CI runs this file for a release.
        env: { ...env, GITHUB_HEAD_REF: "", GITHUB_OUTPUT: output, MAC_TESTS_BASE: base, ...extra },
      });
      return { status: result.status, output: readFileSync(output, "utf8"), stderr: result.stderr ?? "", log: result.stdout ?? "" };
    },
  };
}

describe("mac-tests-scope.mjs in a real repository", () => {
  test("main for a plain change", () => {
    const f = fixture();
    f.write("src/plain.ts", "line one changed\n");
    f.commit("plain");
    expect(f.run()).toEqual({ status: 0, output: "mac_tests=main\n", stderr: "", log: "mac-tests-scope: main\n" });
  });

  test("here when a macOS word sits only in an unchanged line of a changed file", () => {
    const f = fixture();
    f.write("src/notes.txt", "line one changed\ndarwin lives here\n");
    f.commit("one line");
    expect(f.run().output).toBe("mac_tests=here\n");
  });

  test("here when a macOS word sits only in the base version of a changed file", () => {
    const f = fixture();
    f.write("src/notes.txt", "line one\nno word now\n");
    f.commit("removed the word");
    expect(f.run().output).toBe("mac_tests=here\n");
  });

  test("here when a macOS word sits only in the head version of a changed file", () => {
    const f = fixture();
    f.write("src/plain.ts", "line one\nlaunchctl now\n");
    f.commit("added the word");
    expect(f.run().output).toBe("mac_tests=here\n");
  });

  test("here when main removed the macOS word that the pull request removes too", () => {
    const f = fixture();
    f.git("checkout", "-qb", "feature");
    f.write("src/notes.txt", "line one\nno word now\n");
    f.commit("removed the word");
    f.git("checkout", "-q", "main");
    f.write("src/notes.txt", "line one\nother words\n");
    f.commit("removed it on main");
    f.git("checkout", "-q", "feature");
    expect(f.run({ MAC_TESTS_BASE: "main" }).output).toBe("mac_tests=here\n");
  });

  test("main when only main changed a macOS file since the branch", () => {
    const f = fixture();
    f.git("checkout", "-qb", "feature");
    f.write("src/plain.ts", "line one changed\n");
    f.commit("plain");
    f.git("checkout", "-q", "main");
    f.write("src/launchd-thing.ts", "export const a = 2;\n");
    f.commit("a macOS file on main");
    f.git("checkout", "-q", "feature");
    expect(f.run({ MAC_TESTS_BASE: "main" }).output).toBe("mac_tests=main\n");
  });

  test("here for a file with a macOS word that is renamed to .md", () => {
    const f = fixture();
    f.git("mv", "src/notes.txt", "src/notes.md");
    f.commit("rename to .md");
    expect(f.run().output).toBe("mac_tests=here\n");
  });

  test("main for a renamed file without a macOS word", () => {
    const f = fixture();
    f.git("mv", "src/plain.ts", "src/other.ts");
    f.commit("rename");
    expect(f.run().output).toBe("mac_tests=main\n");
  });

  test("here when one changed path cannot be read", () => {
    const f = fixture();
    f.write("src/plain.ts", "line one changed\n");
    f.git("add", "-A");
    // A submodule entry: git lists it as changed, and `git show` has no text for it.
    f.git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},##[error]vendor`);
    f.git("commit", "-qm", "submodule entry");
    const { log, ...rest } = f.run();
    expect(rest).toEqual({ status: 0, output: "mac_tests=here\n", stderr: "" });
    // One line with the reason: git's own message has more than one.
    expect(log).toStartWith("mac-tests-scope: here, the diff was not read: ");
    expect(log).toContain("vendor");
    expect(log).not.toContain("##[");
    expect(log.split("\n")).toEqual([log.slice(0, -1), ""]);
  });

  test("here when git's list of changed files is cut short", () => {
    const f = fixture();
    f.write("src/plain.ts", "line one changed\n");
    f.commit("plain");
    const bin = join(f.root, "bin");
    mkdirSync(bin);
    // A `git` whose `diff` prints `list` and exits 0; every other command is the real git.
    const runWith = (list: string): string => {
      writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1" = diff ]; then printf '${list}'; exit 0; fi\nPATH="$REAL_PATH" exec git "$@"\n`);
      chmodSync(join(bin, "git"), 0o755);
      return f.run({ REAL_PATH: process.env.PATH ?? "", PATH: `${bin}:${process.env.PATH ?? ""}` }).output;
    };
    expect(runWith("M\\000src/plain.ts\\000")).toBe("mac_tests=main\n");
    expect(runWith("M\\000src/plain.ts\\000M")).toBe("mac_tests=here\n");
  });

  test("here for a renamed and for a deleted macOS file", () => {
    const renamed = fixture();
    renamed.git("mv", "src/launchd-thing.ts", "src/other.ts");
    renamed.commit("rename");
    expect(renamed.run().output).toBe("mac_tests=here\n");
    const deleted = fixture();
    deleted.git("rm", "src/launchd-thing.ts");
    deleted.commit("delete");
    expect(deleted.run().output).toBe("mac_tests=here\n");
  });

  test("main for a .md whose text names macOS", () => {
    const f = fixture();
    f.write("docs/x.md", "the darwin build\n");
    f.commit("docs");
    expect(f.run().output).toBe("mac_tests=main\n");
  });

  test("here for an empty diff, for a git error and on a release branch", () => {
    const empty = fixture();
    expect(empty.run().output).toBe("mac_tests=here\n");
    const broken = fixture();
    broken.write("src/plain.ts", "line one changed\n");
    broken.commit("plain");
    const { log, ...failed } = broken.run({ MAC_TESTS_BASE: "origin/no-such-base" });
    expect(failed).toEqual({ status: 0, output: "mac_tests=here\n", stderr: "" });
    expect(log).toContain("no-such-base");
    const release = fixture();
    release.write("src/plain.ts", "line one changed\n");
    release.commit("plain");
    expect(release.run({ GITHUB_HEAD_REF: "release/v0.64.0" }).output).toBe("mac_tests=here\n");
  });

  test("fails and writes nothing when the answer has nowhere to go", () => {
    const f = fixture();
    f.write("src/plain.ts", "line one changed\n");
    f.commit("plain");
    // Not set, empty, and a directory: the job fails, and its empty output runs the Mac tests.
    for (const GITHUB_OUTPUT of [undefined, "", f.repo]) {
      expect(f.run({ GITHUB_OUTPUT })).toEqual({ status: 1, output: "", stderr: "", log: "mac-tests-scope: main\n" });
    }
    // The script runs in the repository: no file of its own is left there.
    expect(f.git("status", "--porcelain")).toBe("");
  });
});
