// mac-tests-scope.mjs: which pull requests build the macOS unit tests here, and
// which leave them to the merge queue.

import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ROOT } from "../../scripts/ci/lane-shards.mjs";
import { decide } from "../../scripts/ci/mac-tests-scope.mjs";
import { tempDir } from "../helpers/temp-dir.ts";

const SCRIPT = join(ROOT, "scripts", "ci", "mac-tests-scope.mjs");

type ChangedFile = { path: string; oldPath?: string; texts?: string[] };
const file = (path: string, texts: string[] = ["plain\n"], oldPath?: string): ChangedFile => ({ path, texts, oldPath });
const answer = (files: ChangedFile[]): string => decide({ headBranch: "feature/x", diff: { ok: true, files } });

describe("mac-tests-scope decide()", () => {
  test("queue for a plain change", () => {
    expect(answer([file("src/plain.ts"), file("docs/guide.md", ["no words here\n"])])).toBe("queue");
  });

  test("queue for a .md whose text names macOS", () => {
    expect(answer([file("docs/guide.md", ["how the darwin build works\n"])])).toBe("queue");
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
  ]) {
    test(`here for the path ${path}`, () => {
      expect(answer([file(path, ["plain\n"])])).toBe("here");
    });
  }

  test("here for a macOS word in a changed file's text", () => {
    expect(answer([file("src/plain.ts", ["plain\n", "uses launchctl\n"])])).toBe("here");
  });

  test("here for a rename whose old name is a macOS path", () => {
    expect(answer([file("src/other.ts", ["plain\n"], "src/launchd-thing.ts")])).toBe("here");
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
    repo,
    base,
    git,
    write,
    commit,
    run: (extra: Record<string, string> = {}) => {
      const output = join(root, "out.txt");
      writeFileSync(output, "");
      const result = spawnSync("node", [SCRIPT], {
        cwd: repo,
        encoding: "utf8",
        timeout: 60_000,
        env: { ...process.env, GITHUB_OUTPUT: output, MAC_TESTS_BASE: base, ...extra },
      });
      return { status: result.status, output: readFileSync(output, "utf8"), stderr: result.stderr ?? "" };
    },
  };
}

describe("mac-tests-scope.mjs in a real repository", () => {
  test("queue for a plain change", () => {
    const f = fixture();
    f.write("src/plain.ts", "line one changed\n");
    f.commit("plain");
    expect(f.run()).toEqual({ status: 0, output: "mac_tests=queue\n", stderr: "" });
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

  test("queue for a .md whose text names macOS", () => {
    const f = fixture();
    f.write("docs/x.md", "the darwin build\n");
    f.commit("docs");
    expect(f.run().output).toBe("mac_tests=queue\n");
  });

  test("here for an empty diff, for a git error and on a release branch", () => {
    const empty = fixture();
    expect(empty.run().output).toBe("mac_tests=here\n");
    const broken = fixture();
    broken.write("src/plain.ts", "line one changed\n");
    broken.commit("plain");
    const failed = broken.run({ MAC_TESTS_BASE: "origin/no-such-base" });
    expect(failed).toEqual({ status: 0, output: "mac_tests=here\n", stderr: "" });
    const release = fixture();
    release.write("src/plain.ts", "line one changed\n");
    release.commit("plain");
    expect(release.run({ GITHUB_HEAD_REF: "release/v0.64.0" }).output).toBe("mac_tests=here\n");
  });
});
