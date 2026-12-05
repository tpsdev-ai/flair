#!/usr/bin/env node
// Shared-unit-lane shards (flair#2311).
//
// USAGE
//   node scripts/ci/lane-shards.mjs --list-all
//                                          every test-bearing lane step's name
//   node scripts/ci/lane-shards.mjs --shard <i> [--of <N>]
//                                          shard i's step names (1-based)
//   node scripts/ci/lane-shards.mjs --verify [--of <N>]
//                                          checks command/file agreement and
//                                          the step and file partition
//   Every command refuses an argument it does not take, with exit status 2.

import { readdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isUnitTestFile, testFiles } from "./test-files.mjs";
import { REQUIRED_UNIT_FILES, SHARDS, assignShards, listUnitFiles } from "./unit-shards.mjs";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * `root unit tests`' own per-step limit (flair#2030): 450 s, 1.69x its slowest
 * measured root shard (266 s). It is set on each root unit shard step here
 * because the plan is built here; scripts/test-unit.ts re-exports it so the
 * runner and its tests keep one source of truth.
 */
export const ROOT_STEP_TIMEOUT_MS = 450_000;

/**
 * `n8n-nodes-flair unit tests`' own per-step limit: 360 s. The host-parser
 * test's setup hook is bounded at 300 s; at the DEFAULT matrix its child bounds
 * sum to 260 s; more versions add more when the file is run directly. This 360 s
 * limit is the step's aggregate cap and may cut off cases that are each within
 * their own limits. The package's other tests measured 1.3 s. The step measured
 * 24 s in CI on ae93d9a1 (2026-10-24). If it hangs, the slowest lane shard's
 * other steps still fit (793 - 24 + 360 = 1129 s ≤ 1166 s).
 */
export const N8N_STEP_TIMEOUT_MS = 360_000;

/**
 * How many shards the shared unit lane is split across (flair#2311). Chosen from
 * the lane budget: with the 1200 s budget (flair#2614) the slowest lane shard
 * measured at least 781 s across the last 45 runs' completed legs (a lower bound:
 * its slowest legs were killed at the old 780 s cap), so two shards keep the
 * slowest shard inside the budget (at most about 1.54x headroom). The workflow matrix and this constant are pinned together by
 * lane-shards.test.ts.
 */
export const LANE_SHARDS = 2;

/** The workspace packages whose unit tests the lane runs. */
export const WORKSPACE_PACKAGES = [
  "flair-tool-descriptors",
  "flair-mcp",
  "flair-client",
  "langgraph-flair",
  "n8n-nodes-flair",
  "openclaw-flair",
  "pi-flair",
  "flair-bench",
  "adk-flair-js",
  "cursor-wake-runner",
];

/** Packages with recognized Python test filenames omitted from the Bun plan. */
export const NON_JS_TEST_PACKAGES = ["adk-flair", "hermes-flair"];

/**
 * @param {string} [root]
 */
export function unitPlan(root = ROOT) {
  const requiredFiles = (dir, recursive = true) => {
    const files = testFiles(join(root, dir), recursive);
    if (!files.length) throw new Error(`No unit test files found in ${dir}`);
    return files;
  };
  const rootUnitFiles = listUnitFiles(root);
  const isolatedFiles = requiredFiles("test/unit-isolated");
  const steps = [{
    // flair#1683: the private descriptor package is a build-time source, not a
    // dependency. Vendor its copy into both consumers before anything reads it.
    name: "vendor tool descriptors",
    cwd: root,
    args: ["scripts/vendor-tool-descriptors.mjs"],
    files: [],
  }];
  // Strict typechecks. bun's transpiler STRIPS types rather than checking them,
  // so no `bun test` step can see a type error: a tree that does not compile can
  // report a green lane. These mirror the "Type Check (strict)" CI job.
  const typecheckConfigs = [
    ["resources (strict)", "tsconfig.check.json"],
    ["src (strict, excl. cli.ts)", "tsconfig.check.src.json"],
    ["root CLI", "tsconfig.cli.json"],
    ["test suite (strict)", "tsconfig.test.check.json"],
  ];
  for (const [label, config] of typecheckConfigs) {
    steps.push({ name: `typecheck: ${label}`, cwd: root, args: ["x", "tsc", "--noEmit", "-p", config], files: [] });
  }
  steps.push({ name: "emit server for boundary guard", cwd: root, args: ["x", "tsc", "-p", "tsconfig.json", "--noCheck"], files: [] });
  steps.push({ name: "build root CLI", cwd: root, args: ["run", "build:cli"], files: [] });
  assignShards(rootUnitFiles, SHARDS).forEach((files, index) => {
    steps.push({
      name: `root unit tests (shard ${index + 1}/${SHARDS})`,
      cwd: root,
      args: files.length ? ["test", ...files.map(file => join(root, file))] : [],
      files: files.map(file => join(root, file)),
      timeoutMs: ROOT_STEP_TIMEOUT_MS,
      shard: { index: index + 1, of: SHARDS },
    });
  });
  for (const file of isolatedFiles) {
    steps.push({ name: relative(root, file), cwd: root, args: ["test", file], files: [file] });
  }
  steps.push({ name: "build flair-client", cwd: join(root, "packages/flair-client"), args: ["run", "build"], files: [] });
  steps.push({ name: "build flair-mcp", cwd: join(root, "packages/flair-mcp"), args: ["run", "build"], files: [] });
  // flair#1943: the langgraph-flair contract test asserts a TYPE-LEVEL
  // `const s: BaseStore = new FlairStore(...)` assignability that no `bun test`
  // step can see; type-check that one file against the peer package's types.
  steps.push({
    name: "typecheck: langgraph-flair contract (BaseStore assignability)",
    cwd: join(root, "packages/langgraph-flair"),
    args: [
      "x", "tsc", "--noEmit", "--strict", "--target", "ES2022", "--module", "ESNext",
      "--moduleResolution", "Bundler", "--types", "node,bun-types", "--esModuleInterop",
      "--skipLibCheck", "test/contract.test.ts",
    ],
    files: [],
  });
  for (const pkg of WORKSPACE_PACKAGES) {
    const dir = pkg === "adk-flair-js" ? "test/unit" : "test";
    const cwd = join(root, "packages", pkg);
    const timeoutMs = pkg === "n8n-nodes-flair" ? N8N_STEP_TIMEOUT_MS : undefined;
    steps.push({
      name: `${pkg} unit tests`,
      cwd,
      args: ["test", `./${dir}/`],
      files: requiredFiles(`packages/${pkg}/${dir}`),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  }
  return [...sharedSteps(steps), ...shardedSteps(steps)];
}

/** A lane step is shardable work when it runs test files (root shards included). */
export function isShardedStep(step) {
  return step.shard !== undefined || step.files.length > 0 || step.args[0] === "test";
}

/** The file-bearing lane steps — the ones the shard partition is over. */
export function shardedSteps(steps) {
  return steps.filter(isShardedStep);
}

/** The steps every shard runs first: they carry no test files. */
export function sharedSteps(steps) {
  return steps.filter(step => !isShardedStep(step));
}

/** The load a test-bearing step contributes to its shard: its file count. */
export function weightOf(step) {
  return step.files.length || 1;
}

/**
 * Assign the test-bearing lane steps to `of` shards, deterministically. Steps
 * go in descending weight order into the currently-lightest shard (ties by
 * shard index), so the heavy root-unit shards are spread; a step with no weight
 * differences still lands in exactly one shard. Each shard is returned sorted
 * by step name.
 */
export function assignLaneShards(steps, of = LANE_SHARDS) {
  if (!Number.isInteger(of) || of < 1) {
    throw new Error(`lane shard count must be a positive integer, got ${of}`);
  }
  const ordered = shardedSteps(steps).sort(
    (a, b) => weightOf(b) - weightOf(a) || (a.name < b.name ? -1 : 1),
  );
  const buckets = Array.from({ length: of }, () => []);
  const loads = Array.from({ length: of }, () => 0);
  for (const step of ordered) {
    let lightest = 0;
    for (let i = 1; i < of; i++) if (loads[i] < loads[lightest]) lightest = i;
    buckets[lightest].push(step);
    loads[lightest] += weightOf(step);
  }
  return buckets.map(b => b.sort((a, b) => (a.name < b.name ? -1 : 1)));
}

/** Shard `index` (1-based) of `of`. Throws when the index is out of range. */
export function shardSteps(index, of = LANE_SHARDS, steps = unitPlan()) {
  if (!Number.isInteger(of) || of < 1) throw new Error(`--of must be a positive integer, got ${of}`);
  if (!Number.isInteger(index) || index < 1 || index > of) {
    throw new Error(`--shard must be 1..${of}, got ${index}`);
  }
  return assignLaneShards(steps, of)[index - 1];
}

/** Files ending in .test/_test/.spec/_spec plus js/jsx/ts/tsx/mjs/cjs/mts/cts, case-insensitively, in planned directories. */
export function listLaneFiles(root = ROOT) {
  const found = [
    ...testFiles(join(root, "test"), false),
    ...testFiles(join(root, "test", "unit"), true),
    ...testFiles(join(root, "test", "unit-isolated"), true),
  ];
  for (const pkg of WORKSPACE_PACKAGES) {
    const dir = pkg === "adk-flair-js" ? "test/unit" : "test";
    found.push(...testFiles(join(root, "packages", pkg, dir), true));
  }
  return found.sort();
}

/** Recognized Python test filenames. JS/TS names use the shared isUnitTestFile. */
const NON_JS_TEST_FILE = /^(?:test_.*|.*_test)\.py$/;

/** Matching regular files; skips node_modules, dot entries and symlinks. */
function matchingFiles(dir, match, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const file = join(dir, entry.name);
    if (entry.isDirectory()) matchingFiles(file, match, found);
    else if (entry.isFile() && match(entry.name)) found.push(file);
  }
  return found;
}

/**
 * Package names with recognized JS/TS or Python test filenames.
 * Other languages and omitted files inside planned packages are deferred.
 */
export function discoveredTestPackages(root = ROOT) {
  const base = join(root, "packages");
  const jsTestPackages = [];
  const nonJsTestPackages = [];
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    if (!entry.isDirectory()) continue;
    const dir = join(base, entry.name);
    if (matchingFiles(dir, isUnitTestFile).length) jsTestPackages.push(entry.name);
    else if (matchingFiles(dir, name => NON_JS_TEST_FILE.test(name)).length) nonJsTestPackages.push(entry.name);
  }
  return { jsTestPackages: jsTestPackages.sort(), nonJsTestPackages: nonJsTestPackages.sort() };
}

/** The `packages/*` names whose test files the plan's steps carry. */
export function plannedTestPackages(steps, root = ROOT) {
  const base = join(root, "packages");
  const names = new Set();
  for (const step of shardedSteps(steps)) {
    for (const file of step.files) {
      const rel = relative(base, file);
      if (rel && !rel.startsWith("..") && !isAbsolute(rel)) names.add(rel.split(sep)[0]);
    }
  }
  return [...names].sort();
}

export function laneShardPlans(steps, of = LANE_SHARDS) {
  return assignLaneShards(steps, of).map(shard => [...sharedSteps(steps), ...shard]);
}

function bunDirectoryFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name.startsWith(".") || entry.name === "node_modules" ? [] : bunDirectoryFiles(file);
    }
    return isUnitTestFile(entry.name) ? [file] : [];
  });
}

function expandCommand(step) {
  if (step.shard !== undefined && !step.files.length && !step.args.length) return { files: [], errors: [] };
  if (step.args[0] !== "test" || step.args.length < 2 || step.args.slice(1).some(arg => arg.startsWith("-"))) {
    return { files: [], errors: ["not a targeted bun test command"] };
  }
  const files = new Set();
  const errors = [];
  for (const arg of step.args.slice(1)) {
    try {
      let matched;
      if (isAbsolute(arg) || arg.startsWith("./") || arg.startsWith("../")) {
        const target = resolve(step.cwd, arg);
        const stat = statSync(target);
        matched = stat.isDirectory() ? bunDirectoryFiles(target) : [target];
      } else {
        matched = bunDirectoryFiles(step.cwd).filter(file => relative(step.cwd, file).includes(arg));
      }
      if (!matched.length) throw new Error(`no test files match ${arg}`);
      for (const file of matched) files.add(file);
    } catch { errors.push(`unmatched target: ${arg}`); }
  }
  return { files: [...files].sort(), errors };
}

export function commandFiles(step) {
  const { files, errors } = expandCommand(step);
  if (errors.length) throw new Error(errors.join(", "));
  return files;
}

export function laneCoverage(steps, shards, allFiles = listLaneFiles(), root = ROOT) {
  const corpusSteps = new Set(shardedSteps(steps).map(step => step.name));
  const setup = new Set(sharedSteps(steps).map(step => step.name));
  const corpusFiles = new Set(allFiles);
  const seenSteps = new Set();
  const seenFiles = new Set();
  const duplicatedSteps = [];
  const duplicatedFiles = [];
  const invalidTestSteps = new Set();
  const fileMismatches = new Map();
  const invalidCommands = new Set();
  const expanded = new Map();
  const inspect = step => {
    if (expanded.has(step)) return expanded.get(step);
    const { files, errors } = expandCommand(step);
    if (errors.length) {
      invalidTestSteps.add(step.name);
      invalidCommands.add(`${step.name}: ${errors.join(", ")}`);
    }
    const declared = new Set(step.files);
    const actual = new Set(files);
    const mismatch = {
      step: step.name,
      declaredOnly: [...declared].filter(file => !actual.has(file)).sort(),
      commandOnly: files.filter(file => !declared.has(file)),
    };
    if (mismatch.declaredOnly.length || mismatch.commandOnly.length) {
      fileMismatches.set(JSON.stringify(mismatch), mismatch);
    }
    expanded.set(step, files);
    return files;
  };
  for (const step of shardedSteps(steps)) inspect(step);
  const invalidSharedSteps = [];
  for (const name of setup) {
    if (shards.some(shard => shard.filter(step => step.name === name).length !== 1)) invalidSharedSteps.push(name);
  }
  for (const shard of shards) {
    for (const step of shard) {
      if (setup.has(step.name)) {
        if (isShardedStep(step)) invalidSharedSteps.push(step.name);
        continue;
      }
      if (!isShardedStep(step)) invalidTestSteps.add(step.name);
      if (seenSteps.has(step.name)) duplicatedSteps.push(step.name);
      seenSteps.add(step.name);
      for (const file of inspect(step)) {
        if (seenFiles.has(file)) duplicatedFiles.push(file);
        seenFiles.add(file);
      }
    }
  }
  const discovered = discoveredTestPackages(root);
  const planned = new Set(plannedTestPackages(steps, root));
  return {
    totalSteps: corpusSteps.size,
    coveredSteps: seenSteps.size,
    totalFiles: corpusFiles.size,
    coveredFiles: seenFiles.size,
    missingSteps: [...corpusSteps].filter(name => !seenSteps.has(name)),
    duplicatedSteps,
    unknownSteps: [...seenSteps].filter(name => !corpusSteps.has(name)),
    missingFiles: [...corpusFiles].filter(file => !seenFiles.has(file)),
    duplicatedFiles,
    unknownFiles: [...seenFiles].filter(file => !corpusFiles.has(file)),
    invalidSharedSteps,
    invalidTestSteps: [...invalidTestSteps],
    fileMismatches: [...fileMismatches.values()],
    invalidCommands: [...invalidCommands],
    missingTestPackages: discovered.jsTestPackages.filter(name => !planned.has(name)),
    unlistedTestPackages: discovered.nonJsTestPackages.filter(name => !NON_JS_TEST_PACKAGES.includes(name)),
    empty: shards.flatMap((shard, index) => (shard.some(isShardedStep) ? [] : [index + 1])),
  };
}

/**
 * Each required root unit file that is not in exactly one root unit shard
 * step, or whose step is not in exactly one lane shard, named by path.
 */
export function requiredLaneProblems(steps, shards, required = REQUIRED_UNIT_FILES, root = ROOT) {
  const problems = [];
  for (const file of required) {
    const path = join(root, file);
    const owners = shardedSteps(steps).filter(step => step.files.includes(path));
    const rootShards = owners.filter(step => step.shard !== undefined && step.cwd === root);
    if (owners.length !== 1 || rootShards.length !== 1) {
      problems.push(`${file} is in ${rootShards.length} root unit shard steps and ${owners.length} test steps`);
      continue;
    }
    const lanes = shards.filter(shard => shard.some(step => step.name === rootShards[0].name)).length;
    if (lanes !== 1) problems.push(`${file} (${rootShards[0].name}) is in ${lanes} lane shards`);
  }
  return problems;
}

export function verifyLaneShards(of = LANE_SHARDS, steps = unitPlan(), allFiles = listLaneFiles(), root = ROOT) {
  const shards = laneShardPlans(steps, of);
  return {
    ...laneCoverage(steps, shards, allFiles, root),
    requiredTotal: REQUIRED_UNIT_FILES.length,
    required: requiredLaneProblems(steps, shards, REQUIRED_UNIT_FILES, root),
  };
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

function usageError(msg) {
  process.stderr.write(
    `lane-shards: ${msg}\nUsage: node scripts/ci/lane-shards.mjs ` +
      `--list-all | --shard <i> [--of <N>] | --verify [--of <N>]\n`,
  );
  process.exit(2);
}

function parseOf(args) {
  const at = args.indexOf("--of");
  if (at === -1) return LANE_SHARDS;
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
    const seen = new Set();
    for (const arg of args.filter(arg => arg.startsWith("--"))) {
      if (seen.has(arg)) usageError(`repeated argument: ${arg}`);
      seen.add(arg);
      if (!["--list-all", "--verify", "--shard", "--of"].includes(arg)) {
        usageError(`unknown argument: ${arg}`);
      }
    }
    if (args.includes("--list-all")) {
      if (args.length !== 1) usageError(`--list-all takes no other arguments`);
      process.stdout.write(`${shardedSteps(unitPlan()).map(step => step.name).sort().join("\n")}\n`);
    } else if (args.includes("--verify")) {
      const rest = args.filter(a => a !== "--verify");
      const of = parseOf(rest);
      if (rest.length !== 0 && !(rest.length === 2 && rest[0] === "--of")) {
        usageError(`--verify takes only --of <N>`);
      }
      const res = verifyLaneShards(of);
      const bad = res.missingSteps.length || res.duplicatedSteps.length || res.unknownSteps.length ||
        res.missingFiles.length || res.duplicatedFiles.length || res.unknownFiles.length || res.empty.length || res.invalidSharedSteps.length || res.invalidTestSteps.length || res.fileMismatches.length ||
        res.missingTestPackages.length || res.unlistedTestPackages.length || res.required.length;
      process.stdout.write(
        `lane shards of ${of}: ${res.coveredSteps}/${res.totalSteps} steps and ` +
          `${res.coveredFiles}/${res.totalFiles} files covered, ` +
          `${res.missingSteps.length + res.missingFiles.length} missing, ` +
          `${res.duplicatedSteps.length + res.duplicatedFiles.length} duplicated, ` +
          `${res.requiredTotal} required root unit files checked, ${res.required.length} required problems\n`,
      );
      if (bad) {
        for (const problem of res.required) process.stderr.write(`required: ${problem}\n`);
        for (const command of res.invalidCommands) process.stderr.write(`invalid command: ${command}\n`);
        for (const mismatch of res.fileMismatches) {
          process.stderr.write(`command/files mismatch: ${mismatch.step}; declared only: ${mismatch.declaredOnly.join(", ") || "(none)"}; command only: ${mismatch.commandOnly.join(", ") || "(none)"}\n`);
        }
        if (res.invalidSharedSteps.length) process.stderr.write(`setup not once in every shard: ${res.invalidSharedSteps.join(", ")}\n`);
        if (res.invalidTestSteps.length) process.stderr.write(`partitioned steps must only run tests: ${res.invalidTestSteps.join(", ")}\n`);
        if (res.missingTestPackages.length) process.stderr.write(`packages with tests missing from the plan: ${res.missingTestPackages.join(", ")}\n`);
        if (res.unlistedTestPackages.length) process.stderr.write(`packages with non-JS tests not in the allowlist: ${res.unlistedTestPackages.join(", ")}\n`);
        if (res.empty.length) process.stderr.write(`empty shards: ${res.empty.join(", ")}\n`);
        if (res.missingSteps.length) process.stderr.write(`missing steps: ${res.missingSteps.join(", ")}\n`);
        if (res.missingFiles.length) process.stderr.write(`missing files: ${res.missingFiles.join(", ")}\n`);
        if (res.duplicatedSteps.length) process.stderr.write(`duplicated steps: ${res.duplicatedSteps.join(", ")}\n`);
        if (res.duplicatedFiles.length) process.stderr.write(`duplicated files: ${res.duplicatedFiles.join(", ")}\n`);
        if (res.unknownSteps.length) process.stderr.write(`unknown steps: ${res.unknownSteps.join(", ")}\n`);
        if (res.unknownFiles.length) process.stderr.write(`unknown files: ${res.unknownFiles.join(", ")}\n`);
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
      process.stdout.write(`${shardSteps(index, of).map(step => step.name).sort().join("\n")}\n`);
    } else {
      usageError(`no command given`);
    }
  } catch (err) {
    process.stderr.write(`lane-shards: ${err?.message ?? err}\n`);
    process.exit(1);
  }
}
