#!/usr/bin/env node
import { existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { testFiles } from "./test-files.mjs";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const ROOT_UNIT_DIR = join(ROOT, "test", "unit");
export const ROOT_TEST_DIR = join(ROOT, "test");

/**
 * The number of shards the lane splits the root unit step into. Six, so each of
 * the lane's three shards carries two root shards (flair#3492): four root shards
 * measured 186-411 s on main on 2026-12-20, and the whole unit lane was near its
 * time budget.
 */
export const SHARDS = 6;

/**
 * Measured slow root unit files, pinned to a shard so the hash assignment cannot
 * put both in one. `deploy-discovery-2283` measured about 120 s and
 * `wait-for-harper` about 113 s on main on 2026-12-20 (flair#3492). Pins apply
 * only at the default root shard count of six. Other root counts use hash assignment.
 */
export const SHARD_PINS = Object.freeze({
  "test/unit/deploy-discovery-2283.test.ts": 2,
  "test/unit/wait-for-harper.test.ts": 6,
});

/**
 * Root unit files every selection must carry: the current-policy, census,
 * refusal and production-auth checks. This list is a minimum, not the file
 * list: discovery still finds and assigns every other file. It is kept apart
 * from listUnitFiles so that a discovery change that drops one of these files
 * fails `--verify` by path, which the shard-union comparison alone cannot do
 * (it compares the shards with the same discovery). Each path must exist, be
 * discovered, and be selected by exactly one shard.
 */
export const REQUIRED_UNIT_FILES = Object.freeze([
  "test/unit/current-policy-cases.test.ts",
  "test/unit/harper-access-refusal.test.ts",
  "test/unit/production-auth.test.ts",
  "test/unit/registration-census.test.ts",
  "test/unit/required-refusals.test.ts",
  "test/unit/surface-census.test.ts",
]);

export function listUnitFiles(root = ROOT) {
  const found = [];
  for (const [dir, recursive] of [["test", false], ["test/unit", true]]) {
    const files = testFiles(join(root, dir), recursive);
    if (!files.length) throw new Error(`No unit test files found in ${dir}`);
    found.push(...files.map(file => relative(root, file)));
  }
  return found.sort();
}

export function assignShards(files, shards) {
  if (!Number.isInteger(shards) || shards < 1) {
    throw new Error(`shard count must be a positive integer, got ${shards}`);
  }
  const buckets = Array.from({ length: shards }, () => []);
  for (const file of files) {
    const pin = shards === SHARDS ? SHARD_PINS[file] : undefined;
    const index = pin === undefined
      ? createHash("sha256").update(file).digest().readUInt32BE(0) % shards
      : pin - 1;
    buckets[index].push(file);
  }
  return buckets.map((b) => b.sort());
}

/** Shard `index` (1-based) of `of`. Throws when the index is out of range. */
export function shardFiles(index, of, files = listUnitFiles()) {
  if (!Number.isInteger(of) || of < 1) throw new Error(`--of must be a positive integer, got ${of}`);
  if (!Number.isInteger(index) || index < 1 || index > of) {
    throw new Error(`--shard must be 1..${of}, got ${index}`);
  }
  return assignShards(files, of)[index - 1];
}

export function coverageReport(allFiles, shards) {
  const all = new Set(allFiles);
  const seen = new Set();
  const duplicated = [];
  for (const shard of shards) {
    for (const file of shard) {
      if (seen.has(file)) duplicated.push(file);
      seen.add(file);
    }
  }
  const missing = [...all].filter((f) => !seen.has(f));
  const unknown = [...seen].filter((f) => !all.has(f));
  const empty = shards.flatMap((files, index) => files.length ? [] : [index + 1]);
  return { total: all.size, covered: seen.size, missing, duplicated, unknown, empty };
}

/**
 * Each `required` path that does not exist under `root`, is not in the
 * discovered `files`, or is not selected exactly once across `shards`, named
 * by path.
 */
export function requiredFileProblems(required, files, shards, root = ROOT) {
  const discovered = new Set(files);
  const selected = new Map();
  for (const shard of shards) for (const file of shard) selected.set(file, (selected.get(file) ?? 0) + 1);
  const problems = [];
  for (const file of required) {
    if (!existsSync(join(root, file))) problems.push(`${file} does not exist`);
    if (!discovered.has(file)) problems.push(`${file} is not discovered`);
    const times = selected.get(file) ?? 0;
    if (times !== 1) problems.push(`${file} is selected ${times} times`);
  }
  return problems;
}

/**
 * A pin names a file by path, and applies only at the default root shard count.
 * A pin whose path is not discovered can never apply: the file it meant stays
 * assigned by hash, and nothing else notices the typo.
 */
export function pinProblems(pins, files, of) {
  if (of !== SHARDS) return [];
  const discovered = new Set(files);
  return Object.keys(pins).filter(file => !discovered.has(file)).map(file => `${file} is not discovered`);
}

export function verifyShards(of, files = listUnitFiles(), required = REQUIRED_UNIT_FILES, root = ROOT, pins = SHARD_PINS) {
  const shards = assignShards(files, of);
  return {
    ...coverageReport(files, shards),
    requiredTotal: required.length,
    required: requiredFileProblems(required, files, shards, root),
    pins: pinProblems(pins, files, of),
  };
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

function usageError(msg) {
  process.stderr.write(
    `unit-shards: ${msg}\nUsage: node scripts/ci/unit-shards.mjs ` +
      `--list-all | --shard <i> [--of <N>] | --verify [--of <N>]\n`,
  );
  process.exit(2);
}

function parseOf(args) {
  const at = args.indexOf("--of");
  if (at === -1) return SHARDS;
  const value = Number(args[at + 1]);
  if (!Number.isInteger(value) || value < 1) usageError(`--of must be a positive integer`);
  return value;
}

const isEntryPoint =
  process.argv[1] &&
  (() => {
    try {
      return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
    } catch {
      return false;
    }
  })();
if (isEntryPoint) {
  const args = process.argv.slice(2);
  try {
    if (args.includes("--list-all")) {
      if (args.length !== 1) usageError(`--list-all takes no other arguments`);
      process.stdout.write(`${listUnitFiles().join("\n")}\n`);
    } else if (args.includes("--verify")) {
      const rest = args.filter((a) => a !== "--verify");
      const of = parseOf(rest);
      if (rest.length !== 0 && !(rest.length === 2 && rest[0] === "--of")) {
        usageError(`--verify takes only --of <N>`);
      }
      const res = verifyShards(of);
      const bad = res.missing.length || res.duplicated.length || res.unknown.length || res.empty.length || res.required.length || res.pins.length;
      process.stdout.write(
        `shards of ${of}: ${res.covered}/${res.total} files covered, ` +
          `${res.missing.length} missing, ${res.duplicated.length} duplicated, ` +
          `${res.requiredTotal} required files checked, ${res.required.length} required problems, ` +
          `${res.pins.length} pin problems\n`,
      );
      if (bad) {
        for (const problem of res.required) process.stderr.write(`required: ${problem}\n`);
        for (const problem of res.pins) process.stderr.write(`pin: ${problem}\n`);
        if (res.empty.length) process.stderr.write(`empty shards: ${res.empty.join(", ")}\n`);
        if (res.missing.length) process.stderr.write(`missing: ${res.missing.join(", ")}\n`);
        if (res.duplicated.length) process.stderr.write(`duplicated: ${res.duplicated.join(", ")}\n`);
        if (res.unknown.length) process.stderr.write(`unknown: ${res.unknown.join(", ")}\n`);
        process.exit(1);
      }
    } else if (args.includes("--shard")) {
      const at = args.indexOf("--shard");
      const index = Number(args[at + 1]);
      const rest = args.filter((a, i) => a !== "--shard" && i !== at + 1);
      const of = parseOf(rest);
      if (rest.length !== 0 && !(rest.length === 2 && rest[0] === "--of")) {
        usageError(`--shard takes only --of <N>`);
      }
      process.stdout.write(`${shardFiles(index, of).join("\n")}\n`);
    } else {
      usageError(`no command given`);
    }
  } catch (err) {
    process.stderr.write(`unit-shards: ${err?.message ?? err}\n`);
    process.exit(1);
  }
}
