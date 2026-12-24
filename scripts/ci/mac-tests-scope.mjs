// mac-tests-scope.mjs — should this pull request build the macOS unit tests,
// or leave them to the push to main after its merge?
//
// The answer is "main" only when the whole diff was read and no rule below
// matched. The rules look for the names of macOS things in the changed files;
// they do not follow imports, so a "main" change can still fail the Mac tests,
// and then it fails them on main, after the merge. A release branch, a path that
// pathInScope() names, a macOS word or a NUL byte anywhere in a changed file
// that is not .md, an empty diff, and a read that failed or was cut short are
// "here", which keeps the Mac tests on the pull request. An unexpected crash
// writes no output, so the output reads empty.
//
// decide() is pure. readDiff() is the thin git layer: it reads the changed
// paths with `git diff --name-status -z --no-renames` in the checkout (never the
// API), so a rename is a deleted and an added file, and each path's whole text
// at the merge base and at the head. No npm packages.

import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const WORDS = /launchd|launchctl|darwin|plist|macos/i;
const EXACT_PATHS = new Set([
  "package.json",
  "bun.lock",
  "scripts/check-darwin-gated-tests.mjs",
  // The Mac job runs these by name, and their text does not name macOS.
  "test/unit/wait-for-harper.test.ts",
  "test/integration/using-flair-seed-2141.test.ts",
  "test/integration/using-flair-seed-reserved-2141.test.ts",
]);
const MAX_BUFFER = 512 * 1024 * 1024;

/** A changed path that keeps the Mac tests here: a macOS word, a CI directory or an exact file. */
export function pathInScope(path) {
  if (typeof path !== "string" || path.length === 0) return true;
  if (WORDS.test(path)) return true;
  if (path.startsWith(".github/") || path.startsWith("scripts/ci/")) return true;
  return EXACT_PATHS.has(path);
}

/**
 * A changed file's whole text that names macOS anywhere, not only in the changed
 * lines. A NUL byte marks a binary or UTF-16 file, where the words may not show.
 */
export function textInScope(text) {
  return typeof text !== "string" || text.includes("\0") || WORDS.test(text);
}

/**
 * `diff` is the reader's answer: { ok: true, files: [{ path, texts }] },
 * where `texts` holds the versions that exist (base first, head last). Anything
 * that is not a complete read of a non-empty diff answers "here".
 */
export function decide({ headBranch, diff }) {
  if (typeof headBranch === "string" && headBranch.startsWith("release/v")) return "here";
  if (!diff || diff.ok !== true) return "here";
  const files = diff.files;
  if (!Array.isArray(files) || files.length === 0) return "here";
  for (const file of files) {
    if (!file || typeof file !== "object") return "here";
    if (pathInScope(file.path)) return "here";
    if (file.path.endsWith(".md")) continue;
    if (!Array.isArray(file.texts) || file.texts.length === 0) return "here";
    if (file.texts.some((text) => textInScope(text))) return "here";
  }
  return "main";
}

function git(args) {
  const raw = execFileSync("git", args, {
    encoding: "buffer",
    maxBuffer: MAX_BUFFER,
    timeout: 120_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return raw;
}

function readText(rev, path) {
  return git(["show", `${rev}:${path}`]).toString("utf8");
}

/** The `--name-status -z` records from `from` to HEAD; a buffer that does not end in NUL was cut short. */
function readRecords(from) {
  const raw = git(["diff", "--name-status", "-z", "--no-renames", from, "HEAD"]).toString("utf8");
  if (raw.length > 0 && !raw.endsWith("\0")) throw new Error("git diff output is not NUL-terminated");
  const fields = raw.split("\0");
  fields.pop();
  const files = [];
  for (let at = 0; at < fields.length; ) {
    const status = fields[at++];
    if (status.length === 0) throw new Error("a diff record has no status");
    const path = fields[at++];
    if (typeof path !== "string" || path.length === 0) throw new Error("a diff record has no path");
    files.push({ status, path });
  }
  return files;
}

function readDiff(base) {
  try {
    const from = git(["merge-base", base, "HEAD"]).toString("utf8").trim();
    const files = readRecords(from).map((record) => {
      const texts = [];
      if (record.status !== "A") texts.push(readText(from, record.path));
      if (record.status !== "D") texts.push(readText("HEAD", record.path));
      return { path: record.path, texts };
    });
    return { ok: true, files };
  } catch (error) {
    return { ok: false, reason: error?.message ?? "git read failed" };
  }
}

function writeOutput(value) {
  const path = process.env.GITHUB_OUTPUT;
  if (!path) return false;
  try {
    appendFileSync(path, `mac_tests=${value}\n`);
    return true;
  } catch {
    return false;
  }
}

function main() {
  const base = process.env.MAC_TESTS_BASE || `origin/${process.env.GITHUB_BASE_REF || "main"}`;
  const diff = readDiff(base);
  const decision = decide({ headBranch: process.env.GITHUB_HEAD_REF ?? "", diff });
  // The reason can carry a file name of the pull request. JSON keeps it on one
  // line, and without a `#` the runner finds no `##[command]` in it.
  console.log(`mac-tests-scope: ${decision}${diff.ok ? "" : `, the diff was not read: ${JSON.stringify(diff.reason).replaceAll("#", "\\u0023")}`}`);
  if (!writeOutput(decision)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    // A crash writes no output: an empty mac_tests runs the Mac tests.
    process.stderr.write(`mac-tests-scope: ${error?.message ?? "unexpected error"}\n`);
    process.exitCode = 1;
  }
}
