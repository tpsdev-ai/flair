#!/usr/bin/env node
// Executable mutation manifests (slice 1).
//
// For each manifest entry: copy the committed tree, install offline into the
// copy, build, run the declared test twice on the pristine copy, apply the
// one-site mutation, rebuild and require the declared assertion to fail with
// the declared message text, restore the saved bytes, rebuild, and require the
// focused run to pass again. Afterwards the copy's tracked working tree and
// index must match the baseline tree recorded by `git write-tree` (the copy has
// no commit; ignored paths are not checked).
//
// Usage:
//   node scripts/ci/mutation-manifests.mjs [--repo <root>] [--manifest <path>]
//                                          [--phase-timeout-ms <n>]
//
// Output: a machine-readable JSON report on stdout and human phase lines on
// stderr. Exit 0 only when every entry passed. Error codes are listed in
// test/mutations/README.md.

import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const SCRIPT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export const ERROR_CODES = Object.freeze([
  "E_USAGE",
  "E_NO_MANIFESTS",
  "E_MANIFEST_JSON",
  "E_UNKNOWN_FIELD",
  "E_MISSING_FIELD",
  "E_INVALID_FIELD",
  "E_VERSION",
  "E_NO_ENTRIES",
  "E_DUPLICATE_ID",
  "E_PROFILE",
  "E_EXPECT_SHORT",
  "E_OLD_EMPTY",
  "E_NEW_EQUALS_OLD",
  "E_SUITE",
  "E_PATH_OUTSIDE_SOURCE",
  "E_SYMLINK",
  "E_FILE_MISSING",
  "E_OLD_NOT_FOUND",
  "E_OLD_DUPLICATE",
  "E_CALLER_DIRTY",
  "E_NOT_GIT",
  "E_COPY",
  "E_INSTALL",
  "E_BUILD",
  "E_UNPARSEABLE_REPORT",
  "E_HOOK_FAILURE",
  "E_ZERO_TESTS",
  "E_MULTIPLE_TESTS",
  "E_OTHER_TEST_FAILED",
  "E_TIMEOUT",
  "E_FAILURE_TYPE",
  "E_FAILURE_TEXT",
  "E_EXPECT_PRESENT",
  "E_MUTATION_SURVIVED",
  "E_PRISTINE_FAIL",
  "E_RESIDUE",
  "E_MUTATED_ABNORMAL_EXIT",
  "E_INDEX_FLAGS",
  "E_DIRTY_RESTORE",
  "E_RESTORE_FAIL",
]);

const ENTRY_FIELDS = ["id", "file", "old", "new", "profile", "suite", "test", "expect"];
const TOP_FIELDS = ["version", "entries"];
const PROFILES = new Set(["integration"]);

class ManifestError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function fail(code, message) {
  throw new ManifestError(code, message);
}

function parseArgs(argv) {
  const opts = { repo: SCRIPT_ROOT, manifest: null, phaseTimeoutMs: 15 * 60 * 1000 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--repo") {
      opts.repo = argv[++i];
      if (!opts.repo) fail("E_USAGE", "--repo needs a value");
    } else if (arg === "--manifest") {
      opts.manifest = argv[++i];
      if (!opts.manifest) fail("E_USAGE", "--manifest needs a value");
    } else if (arg === "--phase-timeout-ms") {
      const raw = argv[++i];
      if (typeof raw !== "string" || !/^[0-9]+$/.test(raw)) {
        fail("E_USAGE", "--phase-timeout-ms needs an integer at least 1");
      }
      const value = Number(raw);
      if (!Number.isSafeInteger(value) || value < 1) {
        fail("E_USAGE", "--phase-timeout-ms needs an integer at least 1");
      }
      opts.phaseTimeoutMs = value;
    } else {
      fail("E_USAGE", `unknown argument: ${arg}`);
    }
  }
  opts.repo = resolve(opts.repo);
  return opts;
}

function spawn(argv, options) {
  const started = process.hrtime.bigint();
  const result = spawnSync(argv[0], argv.slice(1), {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    timeout: options.timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
  });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  const timedOut = Boolean(result.error && result.error.code === "ETIMEDOUT");
  return {
    status: result.status,
    signal: result.signal ?? null,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ?? null,
    timedOut,
    ms,
  };
}

function gitEnv() {
  // Inherited git settings can redirect repository and object writes outside the copy.
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.test",
    GIT_COMMITTER_NAME: "fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.test",
  };
  return env;
}

function git(args, cwd, timeoutMs) {
  return spawn(["git", "-C", cwd, ...args], { cwd, env: gitEnv(), timeoutMs });
}

function assertCleanCaller(repo) {
  const inside = git(["rev-parse", "--is-inside-work-tree"], repo, 120_000);
  if (inside.status !== 0 || inside.stdout.trim() !== "true") {
    fail("E_NOT_GIT", `not a git work tree: ${repo}`);
  }
  const status = git(["status", "--porcelain", "-uall"], repo, 120_000);
  if (status.status !== 0) fail("E_NOT_GIT", status.stderr.trim() || "git status failed");
  if (status.stdout.trim() !== "") {
    fail("E_CALLER_DIRTY", `caller work tree is not clean:\n${status.stdout.trim()}`);
  }
}

function extractHead(repo, destination, scratch) {
  mkdirSync(destination, { recursive: true });
  const tarPath = join(scratch, `tree-${Date.now()}-${process.pid}.tar`);
  const archive = git(["archive", "--format=tar", `--output=${tarPath}`, "HEAD"], repo, 300_000);
  if (archive.status !== 0) {
    fail("E_COPY", `git archive failed: ${archive.stderr.trim() || archive.stdout.trim()}`);
  }
  const extract = spawn(["tar", "-xf", tarPath, "-C", destination], {
    cwd: scratch,
    env: process.env,
    timeoutMs: 300_000,
  });
  rmSync(tarPath, { force: true });
  if (extract.status !== 0) {
    fail("E_COPY", `tar extract failed: ${extract.stderr.trim() || extract.stdout.trim()}`);
  }
}

function initCopyRepo(copy) {
  const init = git(["init", "-q"], copy, 120_000);
  if (init.status !== 0) fail("E_COPY", `git init failed: ${init.stderr.trim()}`);
  const add = git(["add", "-A"], copy, 300_000);
  if (add.status !== 0) fail("E_COPY", `git add failed: ${add.stderr.trim()}`);
  const tree = git(["write-tree"], copy, 120_000);
  if (tree.status !== 0) fail("E_COPY", `git write-tree failed: ${tree.stderr.trim()}`);
  return tree.stdout.trim();
}

function exactFields(object, fields, where) {
  if (object === null || typeof object !== "object" || Array.isArray(object)) {
    fail("E_INVALID_FIELD", `${where} must be an object`);
  }
  for (const key of Object.keys(object)) {
    if (!fields.includes(key)) fail("E_UNKNOWN_FIELD", `${where} has unknown field "${key}"`);
  }
  for (const key of fields) {
    if (!(key in object)) fail("E_MISSING_FIELD", `${where} is missing field "${key}"`);
  }
}

function checkString(value, field, where) {
  if (typeof value !== "string") fail("E_INVALID_FIELD", `${where}.${field} must be a string`);
  return value;
}

function loadManifests(repo, manifestOption) {
  let files;
  if (manifestOption) {
    const candidate = isAbsolute(manifestOption) ? manifestOption : join(repo, manifestOption);
    files = [candidate];
  } else {
    const dir = join(repo, "test", "mutations");
    if (!existsSync(dir)) fail("E_NO_MANIFESTS", `no manifest directory: ${dir}`);
    const entries = readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
    files = entries.map((name) => join(dir, name));
  }
  if (files.length === 0) fail("E_NO_MANIFESTS", "no mutation manifests found");

  const manifests = [];
  for (const file of files) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      if (error instanceof ManifestError) throw error;
      fail("E_MANIFEST_JSON", `${file}: ${error.message}`);
    }
    exactFields(parsed, TOP_FIELDS, file);
    if (parsed.version !== 1) fail("E_VERSION", `${file}: unsupported version ${JSON.stringify(parsed.version)}`);
    if (!Array.isArray(parsed.entries)) fail("E_INVALID_FIELD", `${file}.entries must be an array`);
    if (parsed.entries.length === 0) fail("E_NO_ENTRIES", `${file}: entries is empty`);

    const entries = parsed.entries.map((entry, index) => {
      const where = `${file}.entries[${index}]`;
      exactFields(entry, ENTRY_FIELDS, where);
      const id = checkString(entry.id, "id", where);
      const filePath = checkString(entry.file, "file", where);
      const oldText = checkString(entry.old, "old", where);
      const newText = checkString(entry.new, "new", where);
      const profile = checkString(entry.profile, "profile", where);
      const suite = checkString(entry.suite, "suite", where);
      const testName = checkString(entry.test, "test", where);
      const expectText = checkString(entry.expect, "expect", where);
      if (id === "") fail("E_INVALID_FIELD", `${where}.id must not be empty`);
      if (oldText === "") fail("E_OLD_EMPTY", `${where}.old must not be empty`);
      if (newText === oldText) fail("E_NEW_EQUALS_OLD", `${where}.new must differ from old`);
      if (!PROFILES.has(profile)) fail("E_PROFILE", `${where}.profile must be integration`);
      if (testName === "") fail("E_INVALID_FIELD", `${where}.test must not be empty`);
      if (expectText.length < 12) fail("E_EXPECT_SHORT", `${where}.expect must be at least 12 UTF-16 code units`);
      return {
        id,
        file: filePath,
        old: oldText,
        new: newText,
        profile,
        suite,
        test: testName,
        expect: expectText,
        manifest: file,
      };
    });
    manifests.push(...entries);
  }

  const seen = new Set();
  for (const entry of manifests) {
    if (seen.has(entry.id)) fail("E_DUPLICATE_ID", `duplicate entry id "${entry.id}"`);
    seen.add(entry.id);
  }
  return manifests;
}

function checkSourcePath(copyRoot, relativePath) {
  if (relativePath === "" || isAbsolute(relativePath) || relativePath.includes("\\")) {
    fail("E_PATH_OUTSIDE_SOURCE", `not a relative source path: ${JSON.stringify(relativePath)}`);
  }
  const segments = relativePath.split("/");
  if (segments.some((part) => part === "" || part === "." || part === "..")) {
    fail("E_PATH_OUTSIDE_SOURCE", `not a normalized source path: ${JSON.stringify(relativePath)}`);
  }
  const first = segments[0];
  const allowed =
    (first === "resources" && segments.length >= 2) ||
    (first === "src" && segments.length >= 2) ||
    (first === "packages" && segments.length >= 4 && segments[1] !== "" && segments[2] === "src");
  if (!allowed) {
    fail("E_PATH_OUTSIDE_SOURCE", `path is not under resources/, src/ or packages/<name>/src/: ${relativePath}`);
  }

  let current = copyRoot;
  for (const segment of segments) {
    current = join(current, segment);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) fail("E_FILE_MISSING", `path component does not exist: ${relativePath}`);
    if (stat.isSymbolicLink()) fail("E_SYMLINK", `path component is a symlink: ${relativePath}`);
  }
  const realRoot = realpathSync(copyRoot);
  const realFile = realpathSync(current);
  if (realFile !== realRoot && !realFile.startsWith(realRoot + sep)) {
    fail("E_SYMLINK", `path escapes the copy: ${relativePath}`);
  }
  const stat = lstatSync(current);
  if (!stat.isFile()) fail("E_FILE_MISSING", `not a regular file: ${relativePath}`);
  return current;
}

function checkSuite(copyRoot, suite) {
  if (
    suite === "" ||
    isAbsolute(suite) ||
    suite.includes("\\") ||
    suite.split("/").some((part) => part === ".." || part === "")
  ) {
    fail("E_SUITE", `suite is not a repo-relative regular file: ${JSON.stringify(suite)}`);
  }
  let current = copyRoot;
  for (const segment of suite.split("/")) {
    current = join(current, segment);
    const component = lstatSync(current, { throwIfNoEntry: false });
    if (!component) fail("E_SUITE", `suite component does not exist: ${suite}`);
    if (component.isSymbolicLink()) fail("E_SUITE", `suite component is a symlink: ${suite}`);
  }
  const realRoot = realpathSync(copyRoot);
  const realSuite = realpathSync(current);
  if (realSuite !== realRoot && !realSuite.startsWith(realRoot + sep)) {
    fail("E_SUITE", `suite escapes the copy: ${suite}`);
  }
  const stat = lstatSync(current);
  if (!stat.isFile()) fail("E_SUITE", `suite is not a regular file: ${suite}`);
}

function checkEntryPaths(entry, copyRoot) {
  checkSourcePath(copyRoot, entry.file);
  checkSuite(copyRoot, entry.suite);
}

function validateEntriesOnCopy(entries, copyRoot) {
  for (const entry of entries) {
    const filePath = checkSourcePath(copyRoot, entry.file);
    checkSuite(copyRoot, entry.suite);
    const text = readFileSync(filePath, "utf8");
    let count = 0;
    let from = 0;
    while (true) {
      const hit = text.indexOf(entry.old, from);
      if (hit === -1) break;
      count++;
      if (count === 2) {
        fail("E_OLD_DUPLICATE", `${entry.id}: old text has at least two occurrences in ${entry.file}`);
      }
      // Count overlapping occurrences: the next search starts one code unit
      // on, so `aa` occurs twice in `aaa`.
      from = hit + 1;
    }
    if (count === 0) fail("E_OLD_NOT_FOUND", `${entry.id}: old text not found in ${entry.file}`);
  }
}

function isXmlChar(code) {
  // XML 1.0 Char production.
  return (
    code === 0x9 ||
    code === 0xa ||
    code === 0xd ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0x10ffff)
  );
}

function hasOnlyXmlChars(text) {
  for (const character of text) {
    if (!isXmlChar(character.codePointAt(0))) return false;
  }
  return true;
}

const XML_ENTITIES = Object.freeze({ lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" });
const XML_ENTITY = /&(?:(lt|gt|amp|quot|apos);|#(?:x([0-9a-fA-F]+)|(\d+));)?/g;
const MARKUP_CLOSE = Object.freeze({ comment: "-->", cdata: "]]>", doctype: ">", pi: "?>" });
const REFUSED_MARKUP = Object.freeze({ comment: true, cdata: true, doctype: true, pi: true });

function decodeXml(raw) {
  let valid = true;
  const decoded = raw.replace(XML_ENTITY, (reference, named, hex, decimal) => {
    if (named !== undefined) return XML_ENTITIES[named];
    const code = hex !== undefined ? parseInt(hex, 16) : Number(decimal);
    if (!isXmlChar(code)) {
      valid = false;
      return reference;
    }
    return String.fromCodePoint(code);
  });
  return { decoded, valid };
}

function parseXmlTree(xml) {
  const source = xml.replace(/^\uFEFF/, "");
  if (!hasOnlyXmlChars(source)) return null;
  let index = 0;

  function skipWhitespace() {
    while (index < source.length && /\s/.test(source[index])) index++;
  }

  function readName() {
    const match = /^[A-Za-z_:][\w:.-]*/.exec(source.slice(index));
    if (!match) return null;
    index += match[0].length;
    return match[0];
  }

  function markupKind() {
    if (source.startsWith("<!--", index)) return "comment";
    if (source.startsWith("<![CDATA[", index)) return "cdata";
    if (source.startsWith("<!DOCTYPE", index)) return "doctype";
    if (source.startsWith("<?", index)) return "pi";
    return null;
  }

  function skipMarkup(kind) {
    const close = MARKUP_CLOSE[kind];
    const end = source.indexOf(close, index + 1);
    if (end === -1) return false;
    index = end + close.length;
    return true;
  }

  function consumeMarkup() {
    const kind = markupKind();
    if (!kind) return false;
    if (REFUSED_MARKUP[kind] || !skipMarkup(kind)) return null;
    return true;
  }

  function parseElement() {
    if (source[index] !== "<" || markupKind()) return null;
    index++;
    const name = readName();
    if (!name) return null;
    const attrs = Object.create(null);
    while (true) {
      const before = index;
      skipWhitespace();
      if (source.startsWith("/>", index)) {
        index += 2;
        return { name, attrs, children: [] };
      }
      if (source[index] === ">") {
        index++;
        break;
      }
      if (index === before) return null;
      const attrName = readName();
      if (!attrName || source[index] !== "=") return null;
      index++;
      if (source[index] !== '"') return null;
      const close = source.indexOf('"', index + 1);
      if (close === -1) return null;
      const raw = source.slice(index + 1, close);
      if (raw.includes("<")) return null;
      if (Object.prototype.hasOwnProperty.call(attrs, attrName)) return null;
      const value = decodeXml(raw);
      if (!value.valid) return null;
      attrs[attrName] = value.decoded;
      index = close + 1;
    }
    const children = [];
    while (index < source.length) {
      if (source.startsWith("</", index)) {
        index += 2;
        const closeName = readName();
        if (!closeName || closeName !== name) return null;
        skipWhitespace();
        if (source[index] !== ">") return null;
        index++;
        return { name, attrs, children };
      }
      const consumed = consumeMarkup();
      if (consumed === null) return null;
      if (consumed) continue;
      if (source[index] === "<") {
        const child = parseElement();
        if (!child) return null;
        children.push(child);
        continue;
      }
      const next = source.indexOf("<", index);
      if (next === -1) return null;
      const raw = source.slice(index, next);
      if (raw.includes("]]>") || !decodeXml(raw).valid) return null;
      index = next;
    }
    return null;
  }

  skipWhitespace();
  const declaration = /^<\?xml(?:\s[^?]*)?\?>/i.exec(source.slice(index));
  if (declaration) {
    index += declaration[0].length;
    skipWhitespace();
  }
  while (true) {
    const consumed = consumeMarkup();
    if (consumed === null) return null;
    if (!consumed) break;
    skipWhitespace();
  }
  const root = parseElement();
  if (!root) return null;
  skipWhitespace();
  if (index !== source.length) return null;
  return root;
}

function parseJunit(path) {
  if (!existsSync(path)) return null;
  const xml = readFileSync(path, "utf8");
  const tree = parseXmlTree(xml);
  if (!tree || tree.name !== "testsuites") return null;
  const cases = [];
  const visit = (node) => {
    for (const child of node.children) {
      if (child.name === "testcase" && node.name === "testsuite") {
        const className = child.attrs.classname ?? "";
        const parts = className === "" ? [] : className.split(" > ");
        parts.reverse();
        const failureNode = child.children.find((item) => item.name === "failure");
        cases.push({
          name: child.attrs.name ?? "",
          className,
          fullName: [...parts, child.attrs.name ?? ""].join(" "),
          skipped: child.children.some((item) => item.name === "skipped"),
          failure:
            failureNode && Object.keys(failureNode.attrs).length > 0 ? failureNode.attrs : null,
        });
      }
      visit(child);
    }
  };
  visit(tree);
  return { xml, decoded: decodeXml(xml).decoded, cases };
}

function singleTarget(report, entry) {
  const hooked = report.cases.find((item) => item.name === "(unnamed)" && item.failure);
  if (hooked) fail("E_HOOK_FAILURE", `${entry.id}: hook failed: ${hooked.failure.message ?? ""}`);
  const executed = report.cases.filter((item) => !item.skipped);
  if (executed.length === 0) fail("E_ZERO_TESTS", `${entry.id}: no test matched "${entry.test}"`);
  if (executed.length > 1) {
    fail("E_MULTIPLE_TESTS", `${entry.id}: ${executed.length} tests executed for "${entry.test}"`);
  }
  const target = executed[0];
  if (target.fullName !== entry.test) {
    fail("E_OTHER_TEST_FAILED", `${entry.id}: expected "${entry.test}", ran "${target.fullName}"`);
  }
  return target;
}

function isTimeoutFailure(failure) {
  if (!failure) return false;
  if (failure.type === "TimeoutError") return true;
  return /timed out/i.test(failure.message ?? "");
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function cleanEnv(home, tempDir) {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    CI: "1",
    HOME: home,
    TMPDIR: tempDir,
  };
}

function installEnv() {
  // Bun's --offline cache lives under the caller's HOME. The build and test
  // phases get the per-entry HOME/TMPDIR; only the install reads this cache.
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    CI: "1",
    HOME: process.env.HOME ?? "",
  };
}

function mutateOnce(text, oldText, newText, entryId) {
  let count = 0;
  let from = 0;
  while (true) {
    const hit = text.indexOf(oldText, from);
    if (hit === -1) break;
    count++;
    if (count === 2) fail("E_OLD_DUPLICATE", `${entryId}: old text has at least two occurrences`);
    from = hit + 1;
  }
  if (count === 0) fail("E_OLD_NOT_FOUND", `${entryId}: old text not found`);
  return text.replace(oldText, () => newText);
}

function runTestPhase(entry, copy, env, junitPath, timeoutMs) {
  checkEntryPaths(entry, copy);
  const filter = `^${escapeRegExp(entry.test)}$`;
  return spawn(
    ["bun", "test", entry.suite, "-t", filter, "--reporter=junit", `--reporter-outfile=${junitPath}`],
    { cwd: copy, env, timeoutMs },
  );
}

function checkPassingRun(entry, run, report, phase) {
  if (run.timedOut) fail("E_TIMEOUT", `${entry.id}: ${phase} timed out`);
  if (!report) fail("E_UNPARSEABLE_REPORT", `${entry.id}: ${phase} report is missing or not XML`);
  const target = singleTarget(report, entry);
  if (target.failure) {
    if (isTimeoutFailure(target.failure)) fail("E_TIMEOUT", `${entry.id}: ${phase} timed out`);
    fail("E_PRISTINE_FAIL", `${entry.id}: ${phase} failed: ${target.failure.message ?? target.failure.type}`);
  }
  if (run.status !== 0) fail("E_PRISTINE_FAIL", `${entry.id}: ${phase} exited ${run.status}`);
  if (report.decoded.includes(entry.expect)) {
    fail("E_EXPECT_PRESENT", `${entry.id}: passing report contains the expected failure text`);
  }
}

function checkMutatedExit(entry, run) {
  if (run.timedOut) fail("E_TIMEOUT", `${entry.id}: mutated run timed out`);
  if (run.error) {
    fail(
      "E_MUTATED_ABNORMAL_EXIT",
      `${entry.id}: mutated run ended with a spawn error: ${run.error.code ?? run.error.message}`,
    );
  }
  if (run.signal) {
    fail("E_MUTATED_ABNORMAL_EXIT", `${entry.id}: mutated run was terminated by signal ${run.signal}`);
  }
  if (run.status === null) {
    fail("E_MUTATED_ABNORMAL_EXIT", `${entry.id}: mutated run ended without an exit status`);
  }
}

function checkMutatedRun(entry, run, report) {
  if (run.timedOut) fail("E_TIMEOUT", `${entry.id}: mutated run timed out`);
  if (!report) fail("E_UNPARSEABLE_REPORT", `${entry.id}: mutated report is missing or not XML`);
  if (run.status === 0) fail("E_MUTATION_SURVIVED", `${entry.id}: focused run still passed`);
  const target = singleTarget(report, entry);
  if (!target.failure) fail("E_MUTATION_SURVIVED", `${entry.id}: focused run still passed`);
  if (isTimeoutFailure(target.failure)) fail("E_TIMEOUT", `${entry.id}: mutated run timed out`);
  if (target.failure.type !== "AssertionError") {
    fail("E_FAILURE_TYPE", `${entry.id}: failure type is ${target.failure.type ?? "(none)"}, not AssertionError`);
  }
  if (!(target.failure.message ?? "").includes(entry.expect)) {
    fail(
      "E_FAILURE_TEXT",
      `${entry.id}: failure message does not contain ${JSON.stringify(entry.expect)}: ${target.failure.message ?? ""}`,
    );
  }
}

function assertNoIndexFlags(copy) {
  const listed = git(["ls-files", "-v"], copy, 120_000);
  if (listed.status !== 0) fail("E_COPY", `git ls-files -v failed: ${listed.stderr.trim()}`);
  const flagged = listed.stdout.split("\n").filter((line) => /^[a-zS]/.test(line));
  if (flagged.length > 0) {
    fail("E_INDEX_FLAGS", `tracked files carry an index flag:\n${flagged.join("\n")}`);
  }
}

function trackedResiduePaths(copy, baselineTree) {
  const modified = git(["diff", "--name-only", "--"], copy, 120_000);
  if (modified.status !== 0) fail("E_COPY", `git diff failed: ${modified.stderr.trim()}`);
  const staged = git(["diff", "--cached", "--name-only", baselineTree], copy, 120_000);
  if (staged.status !== 0) fail("E_COPY", `git diff --cached failed: ${staged.stderr.trim()}`);
  return [...new Set([...modified.stdout.split("\n"), ...staged.stdout.split("\n")].filter(Boolean))]
    .map((path) => `changed ${path}`)
    .join("\n");
}

function residuePaths(copy, baselineTree) {
  const modified = git(["diff", "--name-only", "--"], copy, 120_000);
  if (modified.status !== 0) fail("E_COPY", `git diff failed: ${modified.stderr.trim()}`);
  const staged = git(["diff", "--cached", "--name-only", baselineTree], copy, 120_000);
  if (staged.status !== 0) fail("E_COPY", `git diff --cached failed: ${staged.stderr.trim()}`);
  const untracked = git(["ls-files", "--others", "--exclude-standard"], copy, 120_000);
  if (untracked.status !== 0) fail("E_COPY", `git ls-files failed: ${untracked.stderr.trim()}`);
  const paths = [
    ...modified.stdout.split("\n"),
    ...staged.stdout.split("\n"),
    ...untracked.stdout.split("\n"),
  ];
  return [...new Set(paths.filter(Boolean))]
    .map((path) => `changed ${path}`)
    .join("\n");
}

function executeEntry(entry, repo, scratchRoot, phaseTimeoutMs) {
  const entryDir = mkdtempSync(join(scratchRoot, "entry-"));
  const copy = join(entryDir, "repo");
  const home = join(entryDir, "home");
  const tempDir = join(entryDir, "tmp");
  const phases = {};
  const record = { id: entry.id, ok: false, code: null, message: null, phases };
  const time = (name, started) => {
    phases[name] = Math.round(Number(process.hrtime.bigint() - started) / 1e6);
  };

  try {
    mkdirSync(home, { recursive: true });
    mkdirSync(tempDir, { recursive: true });
    let started = process.hrtime.bigint();
    extractHead(repo, copy, entryDir);
    const baselineTree = initCopyRepo(copy);
    time("copy", started);

    started = process.hrtime.bigint();
    const install = spawn(["bun", "install", "--frozen-lockfile", "--offline"], {
      cwd: copy,
      env: installEnv(),
      timeoutMs: phaseTimeoutMs,
    });
    time("install", started);
    if (install.timedOut) fail("E_TIMEOUT", `${entry.id}: install timed out`);
    if (install.status !== 0) {
      fail("E_INSTALL", `${entry.id}: install failed (${install.status}): ${(install.stderr || install.stdout).trim()}`);
    }

    const env = cleanEnv(home, tempDir);
    const filePath = join(copy, entry.file);
    const savedBytes = readFileSync(filePath);

    started = process.hrtime.bigint();
    const build1 = spawn(["bun", "run", "build"], { cwd: copy, env, timeoutMs: phaseTimeoutMs });
    time("build", started);
    if (build1.timedOut) fail("E_TIMEOUT", `${entry.id}: build timed out`);
    if (build1.status !== 0) fail("E_BUILD", `${entry.id}: build failed (${build1.status}): ${(build1.stderr || build1.stdout).trim()}`);

    const run1Path = join(entryDir, "junit-pristine-1.xml");
    started = process.hrtime.bigint();
    const run1 = runTestPhase(entry, copy, env, run1Path, phaseTimeoutMs);
    time("run1", started);
    checkPassingRun(entry, run1, parseJunit(run1Path), "first pristine run");

    const run2Path = join(entryDir, "junit-pristine-2.xml");
    started = process.hrtime.bigint();
    const run2 = runTestPhase(entry, copy, env, run2Path, phaseTimeoutMs);
    time("run2", started);
    if (run2.timedOut) fail("E_TIMEOUT", `${entry.id}: second pristine run timed out`);
    const report2 = parseJunit(run2Path);
    const executed2 = report2 ? report2.cases.filter((item) => !item.skipped) : [];
    const target2 =
      executed2.length === 1 && executed2[0].fullName === entry.test ? executed2[0] : null;
    if (target2?.failure && isTimeoutFailure(target2.failure)) {
      fail("E_TIMEOUT", `${entry.id}: second pristine run timed out`);
    }
    if (!report2 || run2.status !== 0) {
      if (target2?.failure) {
        fail("E_RESIDUE", `${entry.id}: second pristine run failed; the first run left state behind`);
      }
      checkPassingRun(entry, run2, report2, "second pristine run");
    }
    checkPassingRun(entry, run2, report2, "second pristine run");

    const pristineResidue = trackedResiduePaths(copy, baselineTree);
    if (pristineResidue !== "") {
      fail("E_RESIDUE", `${entry.id}: pristine runs left the copy dirty:\n${pristineResidue}`);
    }

    checkEntryPaths(entry, copy);
    started = process.hrtime.bigint();
    writeFileSync(filePath, mutateOnce(savedBytes.toString("utf8"), entry.old, entry.new, entry.id));
    time("mutate", started);

    started = process.hrtime.bigint();
    const build2 = spawn(["bun", "run", "build"], { cwd: copy, env, timeoutMs: phaseTimeoutMs });
    time("mutatedBuild", started);
    if (build2.timedOut) fail("E_TIMEOUT", `${entry.id}: mutated build timed out`);
    if (build2.status !== 0) fail("E_BUILD", `${entry.id}: mutated build failed (${build2.status}): ${(build2.stderr || build2.stdout).trim()}`);

    const run3Path = join(entryDir, "junit-mutated.xml");
    started = process.hrtime.bigint();
    const run3 = runTestPhase(entry, copy, env, run3Path, phaseTimeoutMs);
    time("mutatedRun", started);
    checkMutatedExit(entry, run3);
    checkMutatedRun(entry, run3, parseJunit(run3Path));

    started = process.hrtime.bigint();
    writeFileSync(filePath, savedBytes);
    time("restore", started);

    started = process.hrtime.bigint();
    const build3 = spawn(["bun", "run", "build"], { cwd: copy, env, timeoutMs: phaseTimeoutMs });
    time("restoreBuild", started);
    if (build3.timedOut) fail("E_TIMEOUT", `${entry.id}: restore build timed out`);
    if (build3.status !== 0) fail("E_BUILD", `${entry.id}: restore build failed (${build3.status}): ${(build3.stderr || build3.stdout).trim()}`);

    const run4Path = join(entryDir, "junit-restored.xml");
    started = process.hrtime.bigint();
    const run4 = runTestPhase(entry, copy, env, run4Path, phaseTimeoutMs);
    time("restoreRun", started);
    if (run4.timedOut) fail("E_TIMEOUT", `${entry.id}: restore run timed out`);
    const report4 = parseJunit(run4Path);
    if (!report4) fail("E_UNPARSEABLE_REPORT", `${entry.id}: restore report is missing or not XML`);
    const restoredTarget = singleTarget(report4, entry);
    if (restoredTarget.failure && isTimeoutFailure(restoredTarget.failure)) {
      fail("E_TIMEOUT", `${entry.id}: restore run timed out`);
    }
    if (!readFileSync(filePath).equals(savedBytes)) {
      fail("E_DIRTY_RESTORE", `${entry.id}: the restored file changed during the restore run`);
    }
    if (run4.status !== 0) fail("E_RESTORE_FAIL", `${entry.id}: restore run exited ${run4.status}`);
    if (restoredTarget.failure) {
      fail("E_RESTORE_FAIL", `${entry.id}: restore run failed: ${restoredTarget.failure.message ?? restoredTarget.failure.type}`);
    }
    if (report4.decoded.includes(entry.expect)) {
      fail("E_EXPECT_PRESENT", `${entry.id}: restore report contains the expected failure text`);
    }

    started = process.hrtime.bigint();
    assertNoIndexFlags(copy);
    const residue = residuePaths(copy, baselineTree);
    time("residue", started);
    if (residue !== "") fail("E_RESIDUE", `${entry.id}: copy is not clean after the run:\n${residue}`);

    record.ok = true;
  } catch (error) {
    if (error instanceof ManifestError) {
      record.code = error.code;
      record.message = error.message;
    } else {
      record.code = "E_COPY";
      record.message = error?.stack ?? String(error);
    }
  } finally {
    rmSync(entryDir, { recursive: true, force: true });
  }
  return record;
}

function formatPhases(phases) {
  return Object.entries(phases)
    .map(([name, ms]) => `${name} ${(ms / 1000).toFixed(2)}s`)
    .join(", ");
}

function main(argv) {
  const manifestEntries = [];
  const records = [];
  let opts;
  try {
    opts = parseArgs(argv);
    assertCleanCaller(opts.repo);
    manifestEntries.push(...loadManifests(opts.repo, opts.manifest));

    const scratchRoot = mkdtempSync(join(tmpdir(), "mutation-manifests."));
    try {
      const validationCopy = join(scratchRoot, "validate");
      extractHead(opts.repo, validationCopy, scratchRoot);
      validateEntriesOnCopy(manifestEntries, validationCopy);
      rmSync(validationCopy, { recursive: true, force: true });

      for (const entry of manifestEntries) {
        process.stderr.write(`mutation-manifests: ${entry.id}\n`);
        const record = executeEntry(entry, opts.repo, scratchRoot, opts.phaseTimeoutMs);
        records.push(record);
        if (record.ok) {
          process.stderr.write(`mutation-manifests: ${entry.id} OK (${formatPhases(record.phases)})\n`);
        } else {
          process.stderr.write(`mutation-manifests: ${entry.id} ${record.code}: ${record.message}\n`);
        }
      }
    } finally {
      rmSync(scratchRoot, { recursive: true, force: true });
    }

    assertCleanCaller(opts.repo);
  } catch (error) {
    const code = error instanceof ManifestError ? error.code : "E_COPY";
    const message = error?.message ?? String(error);
    process.stderr.write(`mutation-manifests: ${code}: ${message}\n`);
    const report = { ok: false, entries: records, errors: [{ code, message }] };
    process.stdout.write(JSON.stringify(report) + "\n");
    process.exitCode = 1;
    return;
  }

  const errors = records
    .filter((record) => !record.ok)
    .map((record) => ({ code: record.code, message: record.message, id: record.id }));
  if (errors.length === 0 && records.length === 0) {
    errors.push({ code: "E_NO_MANIFESTS", message: "no entries ran" });
  }
  const report = { ok: errors.length === 0, entries: records, errors };
  process.stdout.write(JSON.stringify(report) + "\n");
  process.exitCode = report.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
