#!/usr/bin/env node
/**
 * check-dep-ages.mjs — supply-chain bake-time gate.
 *
 * The checked fields are `dependencies`, `devDependencies`,
 * `optionalDependencies` and `overrides` (the root package.json and each
 * packages/<name>/package.json; a bun.lock workspace outside those fails the
 * gate). An exact pin is checked at its declared version, except in
 * `devDependencies`, where exact pins are not checked. A range is checked at
 * the version bun.lock resolves it to (resolveRangedDeps in the collector); a
 * range the gate cannot resolve fails it, and an override range with no
 * installed copy in its scope is named, with nothing to check.
 *
 * THIS SCRIPT IS THE CLI ENTRY POINT. It imports the pure gate logic from
 * scripts/lib/check-dep-ages-collect.mjs and always runs the gate.
 * There is no "am I the main module" check: the gate ALWAYS executes.
 *
 * Override for the repo root this script scans (for TEST FIXTURES only):
 *   FLAIR_CHECK_DEP_AGES_ROOT=/path/to/fixture node scripts/check-dep-ages.mjs
 *
 * `--ci` marks THIS invocation as the CI gate (the workflow passes it). The CI
 * gate scans the checked-out repository whatever the environment says, so it
 * refuses FLAIR_CHECK_DEP_AGES_ROOT, FLAIR_DEP_MIN_AGE_DAYS and
 * FLAIR_DEP_KEEP_CURRENT when present (even empty) alongside `--ci`.
 *
 * The gate accepts ONLY no arguments or exactly `--ci`; any other argument
 * exits 2, so a typo cannot silently run WITHOUT the CI guard.
 *
 * An explicit flag is used rather than a sniffed `CI=true`: the flag is the
 * invocation's OWN statement of intent, it cannot be set by accident in a
 * developer shell, and it is visible in the workflow file — unlike an ambient
 * variable any environment can set.
 *
 * Exit codes:
 *   0 — all checked deps older than the threshold (or nothing to check)
 *   1 — at least one dep too fresh
 *   2 — registry fetch failure (treated as fail, not warn — better safe), a
 *       refused CI environment, non-empty or malformed `resolutions`,
 *       an unexpected argument, an unsupported dependency or `overrides` form, or an invalid
 *       or expired exemption allowlist entry
 */

import { lstatSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  collectDeps,
  collectRangedDeps,
  collectUnsupportedDeps,
  collectUnsupportedOverrides,
  lockWorkspaces,
  parseBunLockText,
  resolveRangedDeps,
} from "./lib/check-dep-ages-collect.mjs";

const ARGS = process.argv.slice(2);

// Accept ONLY no arguments (tests, local use) or exactly `--ci` (the CI gate).
// Anything else exits 2 BEFORE scanning: a typo must not silently run without
// the CI guard.
const IS_CI_GATE = ARGS.length === 1 && ARGS[0] === "--ci";
if (ARGS.length > 0 && !IS_CI_GATE) {
  console.error(`check-dep-ages: unexpected argument(s): ${ARGS.join(" ")}`);
  console.error("Accepted: no arguments, or exactly --ci (the CI gate's own flag).");
  process.exit(2);
}

const REPO_ROOT = process.env.FLAIR_CHECK_DEP_AGES_ROOT ??
  join(dirname(fileURLToPath(import.meta.url)), "..");

function readPkg(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

// ── Dated exemption allowlist ──────────────────────────────────────────────
//
// A security fix can need a version younger than the bake window (a patch
// release pinned through `overrides`, say). Those are enumerated with a hard
// expiry in .github/dep-age-allowlist.json.
// An expired entry fails the gate: re-read the reason before re-dating, or
// remove the entry.
const ALLOWLIST_REL = join(".github", "dep-age-allowlist.json");
const GHSA_RE = /^GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The UTC midnight of a calendar date written as YYYY-MM-DD, or null. Only a
 * string that names a real day passes: the parsed date must format back to the
 * same string, so "2099-13-01" and "2026-02-30" are refused.
 */
function parseCalendarDate(value) {
  if (typeof value !== "string" || !ISO_DATE_RE.test(value)) return null;
  const ms = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10) === value ? ms : null;
}

/**
 * Read and validate the exemption allowlist at <root>/.github/dep-age-allowlist.json.
 * A MISSING file means "no exemptions" — test fixtures and downstream adopters
 * have none. An unreadable or malformed file is an error, never a silent pass.
 * Returns the unexpired entries and the expired ones separately.
 */
function readAllowlist(root) {
  const path = join(root, ALLOWLIST_REL);
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { entries: [], expired: [] };
    throw new Error(`cannot read ${path}: ${err?.message ?? err}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`${path} is not valid JSON: ${err?.message ?? err}`);
  }
  if (!Array.isArray(parsed?.entries)) {
    throw new Error(`${path} must have an "entries" array.`);
  }
  const today = new Date().toISOString().slice(0, 10);
  const entries = [];
  const expired = [];
  const problems = [];
  parsed.entries.forEach((entry, i) => {
    const where = `${path} entries[${i}]`;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      problems.push(`${where} must be an object.`);
      return;
    }
    const ghsa = Array.isArray(entry.ghsa) ? entry.ghsa : [entry.ghsa];
    const bad = [];
    if (typeof entry.package !== "string" || entry.package === "") bad.push(`"package" must be a non-empty string`);
    if (typeof entry.version !== "string" || entry.version === "") bad.push(`"version" must be a non-empty string`);
    if (ghsa.length === 0 || !ghsa.every((g) => typeof g === "string" && GHSA_RE.test(g))) {
      bad.push(`"ghsa" must name at least one GHSA advisory id`);
    }
    const added = parseCalendarDate(entry.added);
    const expires = parseCalendarDate(entry.expires);
    if (added === null) bad.push(`"added" must be a calendar date string, YYYY-MM-DD`);
    if (expires === null) {
      bad.push(`"expires" must be a calendar date string, YYYY-MM-DD`);
    } else if (added !== null && expires <= added) {
      bad.push(`"expires" (${entry.expires}) must be after "added" (${entry.added})`);
    }
    if (typeof entry.reason !== "string" || entry.reason.trim() === "") bad.push(`"reason" must be a non-empty string`);
    if (bad.length > 0) {
      problems.push(`${where}: ${bad.join("; ")}`);
      return;
    }
    const normalized = {
      package: entry.package,
      version: entry.version,
      ghsa,
      added: entry.added,
      expires: entry.expires,
      reason: entry.reason,
    };
    if (today >= entry.expires) expired.push(normalized);
    else entries.push(normalized);
  });
  if (problems.length > 0) {
    throw new Error(`Invalid ${path}:\n  - ${problems.join("\n  - ")}`);
  }
  return { entries, expired };
}

// ── Main gate logic (always runs — no main-detection guard) ──────────────────

/** The declarations of a checked version: one line per manifest with an exact pin, then one line per ranged declaration with where it sits. */
function declarationLines(entry) {
  return [
    ...entry.declaredIn.map((p) => `    declared in ${p}`),
    ...(entry.ranges ?? []).map((r) => `    declared in ${r.declaredIn} ${r.at} (range "${r.spec}")`),
  ];
}

async function main() {
  if (IS_CI_GATE) {
    for (const variable of ["FLAIR_CHECK_DEP_AGES_ROOT", "FLAIR_DEP_MIN_AGE_DAYS", "FLAIR_DEP_KEEP_CURRENT"]) {
      if (process.env[variable] !== undefined) {
        console.error(`${variable} is present. Refusing to run: --ci requires the checked-out repository and committed policy defaults.`);
        process.exit(2);
      }
    }
    // A registry override decides where publish dates come from. Under --ci it is accepted only
    // when it names a loopback host (the tests serve a fixture registry there; the gate does not
    // check what serves it); any other host is refused.
    const registryOverride = process.env.FLAIR_NPM_REGISTRY;
    if (registryOverride !== undefined) {
      let host = "";
      try {
        const url = new URL(registryOverride);
        if (url.protocol === "http:" || url.protocol === "https:") host = url.hostname;
      } catch {}
      if (!["127.0.0.1", "localhost", "[::1]"].includes(host)) {
        console.error(`FLAIR_NPM_REGISTRY is ${JSON.stringify(registryOverride)}. Refusing to run: under --ci a registry override is accepted only when it names a loopback host (127.0.0.1, localhost or [::1]).`);
        process.exit(2);
      }
    }
  }

  const MIN_AGE_DAYS = Number(process.env.FLAIR_DEP_MIN_AGE_DAYS ?? "7");
  const REGISTRY = process.env.FLAIR_NPM_REGISTRY ?? "https://registry.npmjs.org";

  if (!Number.isFinite(MIN_AGE_DAYS) || MIN_AGE_DAYS < 0) {
    console.error(`Invalid FLAIR_DEP_MIN_AGE_DAYS: ${process.env.FLAIR_DEP_MIN_AGE_DAYS}`);
    process.exit(2);
  }

  // Keep-current allow-list — packages we deliberately want at the latest
  // published version regardless of bake time.
  const DEFAULT_KEEP_CURRENT = new Set([
    "harper",
    "harper-fabric-embeddings",
    "@harperfast/oauth",
  ]);
  const KEEP_CURRENT = new Set([
    ...DEFAULT_KEEP_CURRENT,
    ...(process.env.FLAIR_DEP_KEEP_CURRENT ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  ]);

  // Build the set of (name, version) pairs to check
  const allPkgs = [];
  allPkgs.push({ pkg: readPkg(join(REPO_ROOT, "package.json")), path: "package.json" });

  const packagesDir = join(REPO_ROOT, "packages");
  const { readdirSync } = await import("node:fs");
  for (const entry of readdirSync(packagesDir)) {
    const p = join(packagesDir, entry, "package.json");
    try {
      lstatSync(p);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") continue;
      throw new Error(`Cannot inspect ${p}: ${err?.message ?? err}`);
    }
    try {
      allPkgs.push({ pkg: readPkg(p), path: `packages/${entry}/package.json` });
    } catch (err) {
      throw new Error(`Cannot read or parse ${p}: ${err?.message ?? err}`);
    }
  }

  for (const { pkg, path } of allPkgs) {
    if (pkg.resolutions === undefined) continue;
    if (pkg.resolutions === null || typeof pkg.resolutions !== "object" || Array.isArray(pkg.resolutions)) {
      console.error(`${path} resolutions must be an empty object.`);
      process.exit(2);
    }
    const names = Object.keys(pkg.resolutions);
    if (names.length > 0) {
      for (const name of names) {
        console.error(`${path} resolutions[${JSON.stringify(name)}] is unsupported.`);
      }
      process.exit(2);
    }
  }

  const unsupportedDeps = collectUnsupportedDeps(allPkgs);
  if (unsupportedDeps.length > 0) {
    console.error("Unsupported dependency entries:");
    console.error("");
    for (const u of unsupportedDeps) {
      console.error(`    ${u.declaredIn} ${u.field} ${u.name} "${u.spec}": ${u.reason}`);
    }
    process.exit(2);
  }

  const unsupportedOverrides = collectUnsupportedOverrides(allPkgs);
  if (unsupportedOverrides.length > 0) {
    console.error("Unsupported `overrides` entries:");
    console.error("");
    for (const u of unsupportedOverrides) {
      console.error(`    ${u.declaredIn} ${u.at}: ${u.reason}`);
    }
    process.exit(2);
  }

  const toCheck = collectDeps(allPkgs, KEEP_CURRENT);

  // Ranges are checked at the versions resolveRangedDeps finds in bun.lock, and
  // each workspace the lock records must be a manifest scanned above. The lock
  // is read when it exists, and is required when a checked ranged declaration
  // exists or the root package.json declares "workspaces", so a repo with exact
  // pins only and no workspaces needs no lockfile.
  const ranged = collectRangedDeps(allPkgs, KEEP_CURRENT);
  const lockRequired = ranged.length > 0 || allPkgs[0].pkg.workspaces !== undefined;
  const lockPath = join(REPO_ROOT, "bun.lock");
  let lockText;
  try {
    lockText = readFileSync(lockPath, "utf8");
  } catch (err) {
    if (lockRequired || err?.code !== "ENOENT") {
      if (ranged.length > 0) {
        console.error("Cannot read bun.lock, which ranged declarations are age-checked against:");
        console.error("");
        for (const r of ranged) {
          console.error(`    ${r.declaredIn} ${r.at} "${r.spec}"`);
        }
      } else {
        console.error("Cannot read bun.lock:");
      }
      console.error("");
      console.error(`${err?.message ?? err}`);
      process.exit(2);
    }
  }
  if (lockText !== undefined) {
    let lock;
    try {
      lock = parseBunLockText(lockText);
    } catch (err) {
      console.error(`Cannot parse ${lockPath}:`);
      console.error("");
      console.error(`${err?.message ?? err}`);
      process.exit(2);
    }
    // Each workspace the lock records must be a manifest the scan above read.
    const scannedDirs = new Set(allPkgs.map(({ path }) => (dirname(path) === "." ? "" : dirname(path))));
    const unscanned = Object.keys(lockWorkspaces(lock)).filter((key) => key !== "" && !scannedDirs.has(key));
    if (unscanned.length > 0) {
      console.error("bun.lock workspaces the gate does not scan:");
      console.error("");
      for (const key of unscanned) {
        console.error(`    ${key}`);
      }
      console.error("");
      console.error("The gate reads the root package.json and packages/<name>/package.json. Move each");
      console.error("workspace listed to packages/<name>, or extend the manifest scan in");
      console.error("scripts/check-dep-ages.mjs to read it.");
      process.exit(2);
    }
    const { resolved, unresolved, uninstalled } = resolveRangedDeps(ranged, lock);
    // An overrides rule with no installed copy in its scope has no version to
    // check; name it in the output, before any fail-closed exit below. A range
    // the gate cannot resolve has no version it can check: fail closed.
    if (uninstalled.length > 0) {
      console.log("Override ranges with no installed copy in their scope (nothing to age-check):");
      for (const u of uninstalled) {
        console.log(`    ${u.declaredIn} ${u.at} "${u.spec}"`);
      }
      console.log("");
    }
    if (unresolved.length > 0) {
      console.error("Ranged declarations the gate cannot resolve through bun.lock:");
      console.error("");
      for (const u of unresolved) {
        console.error(`    ${u.declaredIn} ${u.at} "${u.spec}": ${u.reason}`);
      }
      console.error("");
      console.error("A range is age-checked at the version bun.lock resolves it to; these cannot be");
      console.error("resolved, so the gate fails closed. (An override range with no installed copy");
      console.error("in its scope is not a failure: it is listed, with nothing to check.)");
      process.exit(2);
    }
    for (const r of resolved) {
      const key = `${r.name}@${r.version}`;
      let entry = toCheck.get(key);
      if (!entry) {
        entry = { name: r.name, version: r.version, declaredIn: [] };
        toCheck.set(key, entry);
      }
      if (!entry.ranges) entry.ranges = [];
      if (!entry.ranges.some((d) => d.declaredIn === r.declaredIn && d.at === r.at)) {
        entry.ranges.push({ declaredIn: r.declaredIn, at: r.at, spec: r.spec });
      }
    }
  }

  const allowlist = readAllowlist(REPO_ROOT);
  if (allowlist.expired.length > 0) {
    console.error("Expired bake-time exemption(s) in .github/dep-age-allowlist.json:");
    console.error("");
    for (const e of allowlist.expired) {
      console.error(`    ${e.package}@${e.version} — expired ${e.expires} (${e.ghsa.join(", ")})`);
    }
    console.error("");
    console.error("Re-read the reason, then remove the entry or re-date it in a new one.");
    process.exit(2);
  }

  // Every validated, unexpired exemption is unused when nothing is checked.
  function printUnusedExemptions(entries) {
    if (entries.length === 0) return;
    console.log(
      "Unused bake-time exemption(s) in .github/dep-age-allowlist.json (version has aged past the window or is no longer checked):",
    );
    for (const e of entries) {
      console.log(
        `    ${e.package}@${e.version}    — exempt until ${e.expires} (${e.ghsa.join(", ")})`,
      );
    }
    console.log("");
  }

  if (toCheck.size === 0) {
    console.log("✓ No external dependency versions to check.");
    if (KEEP_CURRENT.size > 0) {
      console.log(
        `(${KEEP_CURRENT.size} packages on the keep-current allow-list: ${[...KEEP_CURRENT].sort().join(", ")})`,
      );
    }
    printUnusedExemptions(allowlist.entries);
    process.exit(0);
  }

  console.log(
    `Checking ${toCheck.size} external dependency versions against ${MIN_AGE_DAYS}-day bake-time policy...`,
  );
  if (KEEP_CURRENT.size > 0) {
    console.log(
      `Keep-current allow-list (${KEEP_CURRENT.size} packages, exempt from bake-time): ${[...KEEP_CURRENT].sort().join(", ")}`,
    );
  }
  console.log("");

  // Fetch publish dates from the npm registry
  const now = Date.now();
  const cutoff = now - MIN_AGE_DAYS * 24 * 60 * 60 * 1000;
  const tooFresh = [];
  const fetchFails = [];

  // Transient registry/network errors retry; missing data and 4xx do not.
  function isRetryablePublishTimeError(err) {
    const msg = String(err?.message ?? err);
    if (msg.startsWith("no publish time")) return false;
    // A malformed value is not transient; retrying fetches the same bad body.
    if (msg.startsWith("unparseable publish time")) return false;
    if (/^HTTP 4\d\d/.test(msg) && !/^HTTP 408/.test(msg) && !/^HTTP 429/.test(msg)) {
      return false;
    }
    return true;
  }

  async function getPublishTimeOnce(name, version) {
    const url = `${REGISTRY}/${encodeURIComponent(name).replace(/^%40/, "@")}`;
    const res = await fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const body = await res.json();
    const time = body?.time?.[version];
    if (!time) {
      throw new Error(`no publish time for ${name}@${version}`);
    }
    // Validate the SHAPE before parsing. The publish time must be a STRING.
    // Date.parse coerces a number to a finite date (Date.parse(1) is not an
    // error, so a non-string would be silently accepted) and THROWS on an
    // object whose toString is not callable — and a thrown error here would be
    // RETRIED. Both are registry failures, not age comparisons, so fail closed
    // with the same non-retryable error.
    if (typeof time !== "string") {
      throw new Error(`unparseable publish time for ${name}@${version}: ${JSON.stringify(time)}`);
    }
    const publishedAt = Date.parse(time);
    if (Number.isNaN(publishedAt)) {
      // A present STRING that is not a valid date is equally untrustworthy:
      // fail closed like a fetch failure — never compare it to the cutoff (NaN
      // comparisons are always false and would slip through).
      throw new Error(`unparseable publish time for ${name}@${version}: ${JSON.stringify(time)}`);
    }
    return publishedAt;
  }

  async function getPublishTime(name, version) {
    // One undici fetch failure on a single package used to fail the whole
    // matrix leg. Still fail-closed after retries — don't bypass.
    const attempts = 3;
    let lastErr;
    for (let i = 1; i <= attempts; i++) {
      try {
        return await getPublishTimeOnce(name, version);
      } catch (err) {
        lastErr = err;
        if (!isRetryablePublishTimeError(err) || i === attempts) break;
        await new Promise((r) => setTimeout(r, 200 * 2 ** (i - 1)));
      }
    }
    throw lastErr;
  }

  // Parallelize but cap concurrency to be polite to the registry.
  const tasks = [...toCheck.values()];
  const CONCURRENCY = 10;
  async function runChecks() {
    const cursor = { i: 0 };
    const workers = Array.from({ length: CONCURRENCY }, async () => {
      while (cursor.i < tasks.length) {
        const t = tasks[cursor.i++];
        try {
          const publishedAt = await getPublishTime(t.name, t.version);
          if (publishedAt > cutoff) {
            const ageDays = (now - publishedAt) / (24 * 60 * 60 * 1000);
            tooFresh.push({ ...t, publishedAt, ageDays });
          }
        } catch (err) {
          fetchFails.push({ ...t, error: String(err?.message ?? err) });
        }
      }
    });
    await Promise.all(workers);
  }

  await runChecks();

  // ── Report ────────────────────────────────────────────────────────
  // Partition the too-fresh pins into those named by an unexpired dated
  // exemption and those that are not. Expired entries were refused above.
  const exempted = [];
  const stillFresh = [];
  for (const f of tooFresh) {
    const entry = allowlist.entries.find((e) => e.package === f.name && e.version === f.version);
    if (entry) exempted.push({ ...f, entry });
    else stillFresh.push(f);
  }

  if (exempted.length > 0) {
    console.log("Exempted fresh dependency versions (dated exemption, see docs/supply-chain-policy.md):");
    console.log("");
    for (const f of exempted.sort((a, b) => b.publishedAt - a.publishedAt)) {
      const days = f.ageDays.toFixed(1);
      console.log(
        `    ${f.name}@${f.version}    — published ${new Date(f.publishedAt).toISOString().slice(0, 10)} (${days} days ago; policy: >=${MIN_AGE_DAYS} days); exempt until ${f.entry.expires} (${f.entry.ghsa.join(", ")})`,
      );
      for (const line of declarationLines(f)) console.log(line);
    }
    console.log("");
  }

  if (stillFresh.length > 0) {
    console.error("Dependency versions younger than the bake-time policy:");
    console.error("");
    for (const f of stillFresh.sort((a, b) => b.publishedAt - a.publishedAt)) {
      const days = f.ageDays.toFixed(1);
      console.error(
        `    ${f.name}@${f.version}    — published ${new Date(f.publishedAt).toISOString().slice(0, 10)} (${days} days ago; policy: >=${MIN_AGE_DAYS} days)`,
      );
      for (const line of declarationLines(f)) console.error(line);
    }
    console.error(
      "",
      "Why this matters: supply chain bake-time policy keeps us out of the early-discovery window.",
    );
    console.error(
      "",
      "To exempt a known-good fresh security pin: add a dated entry to .github/dep-age-allowlist.json naming the advisory (see docs/supply-chain-policy.md), OR pin to an older version.",
    );
    process.exit(1);
  }

  if (fetchFails.length > 0) {
    console.error("Failed to fetch publish times for some deps:");
    for (const f of fetchFails) {
      console.error(`   ${f.name}@${f.version}: ${f.error}`);
    }
    console.error("");
    console.error("Treating as fail. If the registry is genuinely down, retry; don't bypass.");
    process.exit(2);
  }

  const unusedExemptions = allowlist.entries.filter(
    (e) => !exempted.some((f) => f.name === e.package && f.version === e.version),
  );
  printUnusedExemptions(unusedExemptions);

  if (exempted.length === 0) {
    console.log(
      `All ${toCheck.size} external dependency versions are at least ${MIN_AGE_DAYS} days old.`,
    );
  } else {
    const names = exempted
      .map((f) => `${f.name}@${f.version}`)
      .sort()
      .join(", ");
    console.log(
      `${toCheck.size - exempted.length} of ${toCheck.size} external dependency versions are at least ${MIN_AGE_DAYS} days old; ${exempted.length} exemption(s) applied: ${names}.`,
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
