#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import { LANE_SHARDS, ROOT } from "./lane-shards.mjs";

export function effectiveMatrix(matrix) {
  const axes = Object.entries(matrix).filter(([key, value]) => key !== "include" && key !== "exclude" && Array.isArray(value));
  const entries = value => Array.isArray(value) ? value : [];
  const matches = (combo, entry) => Object.entries(entry).every(([key, value]) => combo[key] === value);
  const originals = axes.length ? axes.reduce(
    (acc, [key, values]) => acc.flatMap(combo => values.map(value => ({ ...combo, [key]: value }))),
    [{}],
  ).filter(combo => !entries(matrix.exclude).some(entry => matches(combo, entry))) : [];
  const combos = originals.map(combo => ({ ...combo }));
  const added = [];
  // GitHub: original matrix values cannot be overwritten; added values can.
  // https://docs.github.com/en/actions/writing-workflows/workflow-syntax-for-github-actions#jobsjob_idstrategymatrixinclude
  for (const entry of entries(matrix.include)) {
    let merged = false;
    originals.forEach((original, index) => {
      if (Object.keys(entry).some(key => key in original && original[key] !== entry[key])) return;
      Object.assign(combos[index], entry);
      merged = true;
    });
    if (!merged) added.push({ ...entry });
  }
  return [...combos, ...added];
}

export function shardValues(matrix) {
  return [...new Set(effectiveMatrix(matrix).flatMap(combo => combo.shard === undefined ? [] : [Number(combo.shard)]))].sort((a, b) => a - b);
}

/**
 * The runner count must equal the number of distinct matrix shard indices.
 * A larger count can leave shards unrun. A smaller count can make a matrix index invalid.
 */
export function unitLaneRunnerShardCount(text) {
  const doc = load(text);
  const steps = doc?.jobs?.["test-unit"]?.steps;
  const runners = Array.isArray(steps) ? steps.filter(step =>
    typeof step?.run === "string" && /^\s*bun[ \t]+run[ \t]+test:unit(?:\s|$)/m.test(step.run)
  ) : [];
  const name = step => step.name ?? "(unnamed)";
  if (runners.length !== 1) {
    throw new Error(`test-unit requires exactly one bun run test:unit step, found: ${runners.map(name).join(", ") || "none"}`);
  }
  const [runner] = runners;
  if ("if" in runner) throw new Error(`test-unit step "${name(runner)}" must not have an if condition`);
  const command = runner.run.trim();
  const args = command.split(/[ \t]+/);
  const at = args.indexOf("--of");
  const count = args[at + 1];
  if (/[\r\n#;&|]/.test(command) || args.includes("--list") || at < 0 || at !== args.lastIndexOf("--of") ||
      !/^[1-9]\d*$/.test(count) || !Number.isSafeInteger(Number(count))) {
    throw new Error(`test-unit step "${name(runner)}" must run bun run test:unit with exactly one --of followed by a positive decimal integer`);
  }
  return Number(count);
}

export function verifyWorkflowMatrix(text) {
  const doc = load(text);
  const matrix = doc.jobs["test-unit"].strategy.matrix;
  const present = new Set(shardValues(matrix));
  const missing = Array.from({ length: LANE_SHARDS }, (_, i) => i + 1).filter(shard => !present.has(shard));
  if (missing.length) throw new Error(`missing lane shards: ${missing.join(", ")}`);
  const runner = unitLaneRunnerShardCount(text);
  if (runner !== present.size) {
    throw new Error(`unit lane runner --of ${runner} disagrees with the matrix size ${present.size}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length > 3) throw new Error("expected at most one workflow path");
    verifyWorkflowMatrix(readFileSync(process.argv[2] || resolve(ROOT, ".github/workflows/test.yml"), "utf8"));
    console.log("Lane matrix covers all required shard indices.");
  } catch (error) {
    console.error(`lane matrix: ${error.message}`);
    process.exitCode = 1;
  }
}
