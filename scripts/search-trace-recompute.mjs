#!/usr/bin/env node
/**
 * Check returned ids in search traces offline.
 *
 * For each eligible `mcp` or `rest` line, take the first `filters.limit`
 * entries of `legs.fused` and compare their `id` values, in order, with
 * `returned`. Eligibility requires `abstained` and `guarded` to be false.
 *
 * Unless an input error occurs, report exactly the differing lines across
 * all selected files and print a final `SUMMARY`. Skipped lines never
 * produce mismatches.
 *
 * The CLI excludes `.query.jsonl` filenames regardless of case and
 * omits query text from output.
 *
 * node scripts/search-trace-recompute.mjs <line-file-or-trace-dir> [...]
 *
 * Exit 0 for no mismatches, 1 for any mismatch, or 2 for an input or
 * usage error. An input error takes precedence over a mismatch.
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SKIP_REASONS = [
  "skill",
  "abstained",
  "guarded",
  "unusable-flags",
  "unusable-limit",
  "unusable-fused",
  "unusable-returned",
  "unknown-path",
];

function isQueryFile(path) {
  return path.toLowerCase().endsWith(".query.jsonl");
}

function isLineFile(path) {
  return path.toLowerCase().endsWith(".jsonl") && !isQueryFile(path);
}

/** Collect line files and selection errors from the command-line arguments. */
export function collectLineFiles(args) {
  const files = [];
  const errors = [];
  for (const arg of args) {
    const path = resolve(arg);
    let info;
    try {
      info = lstatSync(path);
    } catch (err) {
      errors.push(`${path}: ${err.code || "cannot read"}`);
      continue;
    }
    if (info.isSymbolicLink()) {
      errors.push(`${path}: symbolic link, name the file itself`);
      continue;
    }
    if (info.isDirectory()) {
      let entries;
      try {
        entries = readdirSync(path, { withFileTypes: true });
      } catch (err) {
        errors.push(`${path}: ${err.code || "cannot read directory"}`);
        continue;
      }
      const names = entries
        .filter((entry) => entry.isFile() && isLineFile(entry.name))
        .map((entry) => entry.name);
      for (const child of names.sort()) files.push(join(path, child));
      continue;
    }
    if (!info.isFile()) {
      errors.push(`${path}: not a regular file`);
      continue;
    }
    if (isQueryFile(name(path))) {
      errors.push(`${path}: refusing to read a query file`);
      continue;
    }
    if (!isLineFile(path)) {
      errors.push(`${path}: not a line file`);
      continue;
    }
    files.push(path);
  }
  return { files: [...new Set(files)].sort(), errors };
}

function name(path) {
  return basename(path);
}

function emptyCounts() {
  const skipped = {};
  for (const reason of SKIP_REASONS) skipped[reason] = 0;
  return {
    files: 0,
    lines: 0,
    unparseable: 0,
    markers: 0,
    compared: 0,
    mismatches: 0,
    skipped,
    comparedByPath: { mcp: 0, rest: 0 },
  };
}

function isFusedLeg(legs) {
  if (!legs || typeof legs !== "object" || !Array.isArray(legs.fused)) return false;
  return legs.fused.every(
    (entry) => entry && typeof entry === "object" && typeof entry.id === "string",
  );
}

function isReturned(value) {
  return Array.isArray(value) && value.every((id) => typeof id === "string");
}

/** Classify a parsed line and derive expected ids for eligible records. */
export function classifyLine(line) {
  if (!line || typeof line !== "object" || Array.isArray(line)) return { kind: "unparseable" };
  if (typeof line.kind === "string") return { kind: "marker" };
  if (line.path === "skill") return { kind: "skip", reason: "skill" };
  if (line.path !== "mcp" && line.path !== "rest") return { kind: "skip", reason: "unknown-path" };
  if (line.abstained === true) return { kind: "skip", reason: "abstained" };
  if (line.guarded === true) return { kind: "skip", reason: "guarded" };
  if (line.abstained !== false || line.guarded !== false) return { kind: "skip", reason: "unusable-flags" };
  const limit = line.filters && typeof line.filters === "object" ? line.filters.limit : undefined;
  if (!Number.isInteger(limit) || limit < 0) return { kind: "skip", reason: "unusable-limit" };
  if (!isFusedLeg(line.legs)) return { kind: "skip", reason: "unusable-fused" };
  if (!isReturned(line.returned)) return { kind: "skip", reason: "unusable-returned" };
  return { kind: "compare", expected: line.legs.fused.map((entry) => entry.id).slice(0, limit) };
}

function sameOrder(a, b) {
  if (a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

/**
 * Read and classify every nonblank line in the given line files, including a
 * final line without a newline, comparing eligible records. Stops at the first
 * file it cannot read and returns that error.
 */
export function recomputeFiles(files) {
  const counts = emptyCounts();
  const mismatches = [];
  counts.files = files.length;
  for (const file of files) {
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch (err) {
      return { counts, mismatches, error: `${file}: ${err.code || "cannot read"}` };
    }
    const lines = text.split("\n");
    if (text.endsWith("\n")) lines.pop();
    for (let index = 0; index < lines.length; index += 1) {
      const raw = lines[index];
      if (raw.trim() === "") continue;
      counts.lines += 1;
      let line;
      try {
        line = JSON.parse(raw);
      } catch {
        counts.unparseable += 1;
        continue;
      }
      const verdict = classifyLine(line);
      if (verdict.kind === "unparseable") {
        counts.unparseable += 1;
        continue;
      }
      if (verdict.kind === "marker") {
        counts.markers += 1;
        continue;
      }
      if (verdict.kind === "skip") {
        counts.skipped[verdict.reason] += 1;
        continue;
      }
      counts.compared += 1;
      counts.comparedByPath[line.path] += 1;
      if (!sameOrder(verdict.expected, line.returned)) {
        counts.mismatches += 1;
        mismatches.push({
          file,
          line: index + 1,
          qh: typeof line.qh === "string" ? line.qh : null,
          timestamp: typeof line.timestamp === "string" ? line.timestamp : null,
          path: line.path,
          expected: verdict.expected,
          returned: line.returned,
        });
      }
    }
  }
  return { counts, mismatches, error: null };
}

function formatMismatch(item) {
  return [
    `MISMATCH ${item.file}:${item.line}`,
    `qh=${item.qh ?? "unknown"}`,
    `timestamp=${item.timestamp ?? "unknown"}`,
    `path=${item.path}`,
    `expected=${JSON.stringify(item.expected)}`,
    `returned=${JSON.stringify(item.returned)}`,
  ].join(" ");
}

export function formatSummary(counts) {
  return `SUMMARY ${JSON.stringify(counts)}`;
}

export function main(argv) {
  if (argv.length === 0) {
    process.stderr.write(
      "search-trace-recompute: usage: node scripts/search-trace-recompute.mjs <line-file-or-trace-dir> [...]\n",
    );
    return 2;
  }
  const { files, errors } = collectLineFiles(argv);
  if (errors.length > 0) {
    for (const error of errors) process.stderr.write(`search-trace-recompute: ${error}\n`);
    return 2;
  }
  if (files.length === 0) {
    process.stderr.write("search-trace-recompute: no line files in the given input\n");
    return 2;
  }
  const { counts, mismatches, error } = recomputeFiles(files);
  if (error) {
    process.stderr.write(`search-trace-recompute: ${error}\n`);
    return 2;
  }
  if (counts.lines === 0) {
    process.stderr.write("search-trace-recompute: empty input: the line files hold no records\n");
    return 2;
  }
  for (const item of mismatches) process.stdout.write(`${formatMismatch(item)}\n`);
  process.stdout.write(`${formatSummary(counts)}\n`);
  return counts.mismatches > 0 ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
