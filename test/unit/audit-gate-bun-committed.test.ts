// flair#3222 slice 2 — the COMMITTED Bun exceptions against a pinned observation
// of `bun audit --json` (test/fixtures/audit-bun-observation, see capture.json).
// Case ids (C01, C02) group the cases by the rule they check.
import { describe, it, expect } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MOVED_LOCK_LINES, recordedLockWithMovedLines } from "../helpers/audit-bun-lock.ts";
import { ALLOWLIST, REPO_BUN_LOCK, REPO_ROOT, runGate, summary } from "../helpers/audit-npm-install-fixture.ts";
// @ts-expect-error — plain .mjs helper, no type declarations by design.
import { flattenAdvisories } from "../../scripts/audit-gate.mjs";

const EVIDENCE = join(REPO_ROOT, "test/fixtures/audit-bun-observation");
const STDOUT_PATH = join(EVIDENCE, "bun-audit-stdout.json");
const CAPTURE = JSON.parse(readFileSync(join(EVIDENCE, "capture.json"), "utf8"));
const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
/**
 * The observation was captured with tar 8.0.2 and harper/minimatch 11.0.13; the committed lockfile
 * has 8.2.2 and 11.0.25. The gate gets the recorded text with those three lines from the committed
 * lockfile. The fixture file and its sha256 stay as recorded.
 */
const CAPTURED_LOCK = readFileSync(join(EVIDENCE, "bun.lock.txt"), "utf8");
const RECORDED_LOCK = recordedLockWithMovedLines(CAPTURED_LOCK, REPO_BUN_LOCK);
/** The day the observation is replayed on, with the allowlist history committed that day. */
const REPLAY_DAY = "2027-01-02";
const CASE_MS = 60_000;

const VALIDATE = [{ key: "harper/validate.js", version: "0.13.1" }];
const STREAM_JSON = [{ key: "harper/stream-json", version: "1.9.1" }];
const GLOB = [{ key: "glob", version: "13.0.6" }, { key: "harper/glob", version: "14.0.9" }];
const MINIMATCH = [
  { key: "minimatch", version: "10.2.6" },
  { key: "@earendil-works/pi-coding-agent/minimatch", version: "10.2.5" },
  { key: "glob/minimatch", version: "10.2.5" },
  { key: "harper/minimatch", version: "11.0.25" },
];
const TAR = [
  { key: "tar", version: "8.2.2" },
  { key: "cmake-js/tar", version: "7.5.22" },
  { key: "openclaw/tar", version: "7.5.22" },
  { key: "openclaw-supported/tar", version: "7.5.22" },
];
/** The 20 tar entries renewed in #3415; each must keep exactly the reviewed expiry. */
const RENEWED_TAR_GHSAS = [
  "GHSA-25mm-r35j-6hgm", "GHSA-3wwj-8j6r-q339", "GHSA-4pf9-5fpx-xmr6", "GHSA-6wwr-g865-f46r", "GHSA-72fp-85cc-g945",
  "GHSA-7c32-79xj-j3jp", "GHSA-98v3-7xjr-fg83", "GHSA-9hmx-4f52-v64x", "GHSA-ffhw-4r4q-5cwv", "GHSA-gvrf-jx37-rjv5",
  "GHSA-hqgx-p3r3-2cfg", "GHSA-jmj2-9c5q-vw73", "GHSA-mhqm-9wj8-w7r4", "GHSA-mpg7-vg3p-wc3m", "GHSA-p96f-8xj2-g85p",
  "GHSA-ph3c-p786-j4rp", "GHSA-qv2w-fc3h-pm27", "GHSA-rgjp-p5j7-w36x", "GHSA-wpwg-r92p-fjjh", "GHSA-xm6h-2993-3ch9",
];
const TAR_GHSAS = [
  ...RENEWED_TAR_GHSAS,
  "GHSA-9239-v992-p74f", "GHSA-5qxq-cgm8-6j7r", "GHSA-343g-5v7x-x325",
];

/** The reviewed roster: every committed Bun exception, written out independently of the allowlist. */
const ROSTER: { ghsa: string; package: string; bunCopies: { key: string; version: string }[] }[] = [
  { ghsa: "GHSA-rv73-9c8w-jp4c", package: "validate.js", bunCopies: VALIDATE },
  { ghsa: "GHSA-528h-pc64-c93x", package: "stream-json", bunCopies: STREAM_JSON },
  { ghsa: "GHSA-mjw6-4jj6-33hc", package: "stream-json", bunCopies: STREAM_JSON },
  { ghsa: "GHSA-hqr4-qq8f-hg3x", package: "stream-json", bunCopies: STREAM_JSON },
  { ghsa: "GHSA-3g3m-2fjr-6pw4", package: "glob", bunCopies: GLOB },
  { ghsa: "GHSA-qxr8-q827-836c", package: "glob", bunCopies: GLOB },
  { ghsa: "GHSA-g3hv-75wg-m249", package: "minimatch", bunCopies: MINIMATCH },
  { ghsa: "GHSA-c859-jr93-m5j4", package: "minimatch", bunCopies: MINIMATCH },
  ...TAR_GHSAS.map((ghsa) => ({ ghsa, package: "tar", bunCopies: TAR })),
];
/**
 * Advisories the pinned observation still reports, whose allowlist entries were retired because no
 * copy this lockfile resolves is affected any more: the advisory narrowed (GHSA-c6wh-w8c3-cv3g) or
 * the dependency moved out of its range (GHSA-mrhx-c7xc-m3w5, after n8n-workflow 3.7.3 took zod
 * 4.6.7). The replay drops them from the observation for the roster cases, and pins that the gate
 * refuses them as unlisted against the observation as captured.
 */
const RETIRED = [
  { ghsa: "GHSA-c6wh-w8c3-cv3g", package: "glob", range: "<=14.0.5" },
  { ghsa: "GHSA-mrhx-c7xc-m3w5", package: "zod", range: "<4.6.6" },
];
/**
 * Committed Bun exceptions whose advisory the pinned observation does not report, because
 * GitHub reviewed it after the capture (GHSA-2m3w-6mh6-8j3w: reviewed 2026-12-21). They are
 * not roster records, so the replay cases leave them out; the both-directions case requires
 * each one with exactly the stated bun.lock copies.
 */
const AFTER_CAPTURE: typeof ROSTER = [
  { ghsa: "GHSA-2m3w-6mh6-8j3w", package: "papaparse", bunCopies: [{ key: "harper/papaparse", version: "5.7.0" }] },
  { ghsa: "GHSA-9pfw-68pj-348w", package: "tar", bunCopies: TAR },
  { ghsa: "GHSA-q375-c72j-q2hj", package: "tar", bunCopies: TAR },
  { ghsa: "GHSA-fv35-hr65-fh5c", package: "tar", bunCopies: TAR },
  { ghsa: "GHSA-qm2x-gh7j-rqqf", package: "tar", bunCopies: TAR },
  { ghsa: "GHSA-p4w4-63wp-74wq", package: "tar", bunCopies: TAR },
  { ghsa: "GHSA-844h-fxvq-x544", package: "tar", bunCopies: TAR },
  { ghsa: "GHSA-8282-h5g3-523j", package: "tar", bunCopies: TAR },
  { ghsa: "GHSA-5mp5-f8vr-fwgg", package: "tar", bunCopies: TAR },
  { ghsa: "GHSA-5vw7-xqq4-x9hg", package: "tar", bunCopies: TAR },
  { ghsa: "GHSA-2h56-6pjq-xv8m", package: "tar", bunCopies: TAR },
  { ghsa: "GHSA-hjrx-998g-jwmr", package: "tar", bunCopies: TAR },
  { ghsa: "GHSA-ph72-6qx5-m2gq", package: "glob", bunCopies: GLOB },
  { ghsa: "GHSA-w4g8-mp59-hhc3", package: "glob", bunCopies: GLOB },
];
const sortedCopies = (copies: { key: string; version: string }[]) =>
  [...copies].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
const identity = (r: { ghsa: string; package: string }) => `${r.ghsa} ${r.package}`;

/** The committed entry for each roster record, selected by the roster, not by an allowlist filter. */
const SELECTED = ROSTER.map((record) => {
  const matches = ALLOWLIST.entries.filter((e: any) => e.ghsa === record.ghsa && e.package === record.package && e.sources?.includes("bun"));
  return { record, entry: matches.length === 1 ? matches[0] : undefined, count: matches.length };
});
const ENTRIES = SELECTED.map(({ entry }) => entry);

/** The observation's advisories by identity: severity and range as `bun audit` reported them. */
const OBSERVED = new Map<string, { severity: string; vulnerableVersions: string }>(
  flattenAdvisories(JSON.parse(readFileSync(STDOUT_PATH, "utf8"))).map((a: any) => [identity(a), a]),
);

/** Runs the real gate on the committed lock observation, with `bun` replaying the captured stdout and exit status 1. */
function replay(entries: object[], opts: { dropRetired?: boolean } = {}) {
  let replayedIds: string[] = [];
  let suppliedLock = "";
  const result = runGate({
    entries,
    // The allowlist's bunCopies bind to the recorded lock; the audit output stays the pin.
    lock: RECORDED_LOCK,
    today: REPLAY_DAY,
    historyDate: `${REPLAY_DAY}T12:00:00Z`,
    after: (root) => {
      suppliedLock = readFileSync(join(root, "bun.lock"), "utf8");
      const target = join(root, "bun-audit-stdout.json");
      if (opts.dropRetired) {
        const observed = JSON.parse(readFileSync(STDOUT_PATH, "utf8")) as Record<string, { url?: string }[]>;
        for (const pkg of Object.keys(observed)) {
          observed[pkg] = observed[pkg]!.filter((a) => !RETIRED.some((r) => a.url?.includes(r.ghsa)));
        }
        writeFileSync(target, JSON.stringify(observed));
      } else {
        copyFileSync(STDOUT_PATH, target);
      }
      replayedIds = flattenAdvisories(JSON.parse(readFileSync(target, "utf8"))).map(identity).sort();
      writeFileSync(join(root, "bin/bun"), `#!/bin/sh\ncat '${target}'\nexit 1\n`);
      chmodSync(join(root, "bin/bun"), 0o755);
    },
  });
  return { ...result, replayedIds, suppliedLock };
}

describe("C01 committed_bun_entries_match_pinned_observation", () => {
  // The capture is deliberately pinned and not tied to the committed `bun.lock`,
  // because the Dependency Audit job audits the committed lockfile on every build.
  it("C01 the evidence files are the pinned capture", () => {
    expect(sha256(join(EVIDENCE, "bun.lock.txt"))).toBe("4d13d0f5d1cdb2e03ec962899aacf944d74ba42e8d12489e15564f5f90207895");
    expect(sha256(STDOUT_PATH)).toBe("227c39f195fe462d0d6c5a7727c788e25c31440fc656d0695fe7af3349dc153d");
    expect(CAPTURE.sha256["bun.lock"]).toBe("4d13d0f5d1cdb2e03ec962899aacf944d74ba42e8d12489e15564f5f90207895");
    expect(CAPTURE.sha256["bun-audit-stdout.json"]).toBe("227c39f195fe462d0d6c5a7727c788e25c31440fc656d0695fe7af3349dc153d");
    expect(CAPTURE.revision).toBe("4d6242d8ef6da9c4b48753ceb3057ebc38ed2e6a");
    expect(CAPTURE.bun).toBe("1.4.5");
    expect(CAPTURE.commands).toEqual(["bun install --frozen-lockfile --ignore-scripts", "bun audit --json"]);
    expect(CAPTURE.install.status).toBe(0);
    expect(CAPTURE.audit).toEqual({ status: 1, stderr: "" });
  });

  it("C01 the lockfile that the gate reads is the capture with three lines moved and every other line kept", () => {
    const supplied = replay(ENTRIES).suppliedLock.split("\n");
    const captured = CAPTURED_LOCK.split("\n");
    expect(supplied.length).toBe(captured.length);
    const changed = captured.flatMap((line, i) => (supplied[i] === line ? [] : [{ line: i + 1, from: line, to: supplied[i]! }]));
    expect(changed.map((c) => [c.line, c.from.trim().slice(0, 40), c.to.trim().slice(0, 40)])).toEqual([
      [16, '"tar": "8.0.2",', '"tar": "8.2.2",'],
      [1569, '"tar": ["tar@8.0.2", "", {}, "sha512-1ke', '"tar": ["tar@8.2.2", "", {}, "sha512-SD0'],
      [2269, '"harper/minimatch": ["minimatch@11.0.13"', '"harper/minimatch": ["minimatch@11.0.25"'],
    ]);
    const committed = REPO_BUN_LOCK.split("\n");
    for (const { to } of changed) expect(committed).toContain(to);
  }, CASE_MS);

  for (const { what, recorded, committed } of MOVED_LOCK_LINES) {
    for (const [side, start] of [["recorded", recorded], ["committed", committed]] as const) {
      const without = (text: string) => text.split("\n").filter((line) => !line.trimStart().startsWith(start)).join("\n");
      const twice = (text: string) =>
        text.split("\n").flatMap((line) => (line.trimStart().startsWith(start) ? [line, line] : [line])).join("\n");
      it(`C01 a ${side} lockfile without its ${what} line, or with two, is refused`, () => {
        for (const [edit, found] of [[without, 0], [twice, 2]] as const) {
          const texts = { recorded: CAPTURED_LOCK, committed: REPO_BUN_LOCK };
          texts[side] = edit(texts[side]);
          expect(() => recordedLockWithMovedLines(texts.recorded, texts.committed)).toThrow(
            `lockfile: expected exactly one ${side} ${what} line, found ${found}`,
          );
        }
      });
    }
  }

  it("C01 the roster has 31 records, each with source bun", () => {
    expect(ROSTER.length).toBe(31);
    expect(new Set(ROSTER.map(identity)).size).toBe(31);
  });

  it("C01 the observation reports exactly the roster's advisories plus the retired ones, with the captured severities and ranges", () => {
    expect([...OBSERVED.keys()].sort()).toEqual([...ROSTER, ...RETIRED].map(identity).sort());
    const recorded = CAPTURE.advisories.map((a: any) => [identity(a), a.severity, a.range]);
    const observed = [...OBSERVED].map(([id, a]) => [id, a.severity, a.vulnerableVersions]);
    expect(recorded).toEqual(observed);
  });

  it("C01 the committed Bun entries are the roster and the after-capture records, in both directions", () => {
    for (const { record, entry, count } of SELECTED) {
      expect(`${identity(record)}: ${count}`).toBe(`${identity(record)}: 1`);
      expect(entry.sources).toEqual(["bun"]);
      expect(sortedCopies(entry.bunCopies)).toEqual(sortedCopies(record.bunCopies));
      if (record.package === "tar" && RENEWED_TAR_GHSAS.includes(record.ghsa)) {
        expect(`${identity(record)} expires ${entry.expires}`).toBe(`${identity(record)} expires 2027-02-16`);
      }
    }
    for (const record of AFTER_CAPTURE) {
      expect(OBSERVED.has(identity(record))).toBe(false);
      const matches = ALLOWLIST.entries.filter((e: any) => e.ghsa === record.ghsa && e.package === record.package && e.sources?.includes("bun"));
      expect(`${identity(record)}: ${matches.length}`).toBe(`${identity(record)}: 1`);
      expect(matches[0].sources).toEqual(["bun"]);
      expect(sortedCopies(matches[0].bunCopies)).toEqual(sortedCopies(record.bunCopies));
    }
    const roster = new Set([...ROSTER, ...AFTER_CAPTURE].map(identity));
    const committed = ALLOWLIST.entries.filter((e: any) => Array.isArray(e.sources) && e.sources.includes("bun"));
    expect(committed.map(identity).filter((id: string) => !roster.has(id))).toEqual([]);
    expect(committed.length).toBe(ROSTER.length + AFTER_CAPTURE.length);
  });

  it("C01 the exceptions for the node-forge advisories of 2026-12-28 cover harper's bundled 1.4.0 in the npm install until 2027-03-02", () => {
    const published = [
      "GHSA-4f24-j528-49r3", "GHSA-8vcw-c7rf-mfwq", "GHSA-9qhm-wq3j-j774", "GHSA-cr65-7wx4-q5vw", "GHSA-j9p8-jr9h-jf4f",
      "GHSA-q5xr-2c22-5qfr", "GHSA-v27q-xm59-5w47",
    ];
    const committed = ALLOWLIST.entries.filter((e: any) => published.includes(e.ghsa));
    expect(committed.map((e: any) => `${e.ghsa} ${e.sources} ${e.version} ${e.expires}`).sort()).toEqual([
      "GHSA-4f24-j528-49r3 npm-install 1.4.0 2027-03-02",
      "GHSA-j9p8-jr9h-jf4f npm-install 1.4.0 2027-03-02",
      "GHSA-q5xr-2c22-5qfr npm-install 1.4.0 2027-03-02",
      "GHSA-v27q-xm59-5w47 npm-install 1.4.0 2027-03-02",
    ]);
  });

  it("C01 each node-forge advisory of 2026-12-29 and 2026-12-30 has one entry: npm install, version 1.4.0, until 2027-03-02", () => {
    const published = [
      "GHSA-2c5r-wgj8-9fr5", "GHSA-2j99-9xr9-8qvj", "GHSA-4f2g-8g52-xpr2", "GHSA-6jp5-wpxx-g65c",
      "GHSA-6pgf-8pq2-6hv6", "GHSA-7748-3pxh-4r6r", "GHSA-7v6x-962f-pq9p", "GHSA-c2f4-jhh5-6jxf",
      "GHSA-c8g7-6j84-27x3", "GHSA-ch2x-r546-f75q", "GHSA-fmgx-xj44-xhxr", "GHSA-gf9w-p28v-g2cc",
      "GHSA-hvfg-x766-5wj9", "GHSA-mvv2-m5qf-cfcc", "GHSA-w9q8-q27m-pgqx", "GHSA-wh4r-fjr5-fj52",
      "GHSA-x728-49rf-gm68",
    ];
    const committed = ALLOWLIST.entries.filter((e: any) => published.includes(e.ghsa));
    expect(committed.map((e: any) => `${e.ghsa} ${e.sources} ${e.version} ${e.expires}`).sort()).toEqual([
      "GHSA-2c5r-wgj8-9fr5 npm-install 1.4.0 2027-03-02",
      "GHSA-2j99-9xr9-8qvj npm-install 1.4.0 2027-03-02",
      "GHSA-4f2g-8g52-xpr2 npm-install 1.4.0 2027-03-02",
      "GHSA-6jp5-wpxx-g65c npm-install 1.4.0 2027-03-02",
      "GHSA-6pgf-8pq2-6hv6 npm-install 1.4.0 2027-03-02",
      "GHSA-7748-3pxh-4r6r npm-install 1.4.0 2027-03-02",
      "GHSA-7v6x-962f-pq9p npm-install 1.4.0 2027-03-02",
      "GHSA-c2f4-jhh5-6jxf npm-install 1.4.0 2027-03-02",
      "GHSA-c8g7-6j84-27x3 npm-install 1.4.0 2027-03-02",
      "GHSA-ch2x-r546-f75q npm-install 1.4.0 2027-03-02",
      "GHSA-fmgx-xj44-xhxr npm-install 1.4.0 2027-03-02",
      "GHSA-gf9w-p28v-g2cc npm-install 1.4.0 2027-03-02",
      "GHSA-hvfg-x766-5wj9 npm-install 1.4.0 2027-03-02",
      "GHSA-mvv2-m5qf-cfcc npm-install 1.4.0 2027-03-02",
      "GHSA-w9q8-q27m-pgqx npm-install 1.4.0 2027-03-02",
      "GHSA-wh4r-fjr5-fj52 npm-install 1.4.0 2027-03-02",
      "GHSA-x728-49rf-gm68 npm-install 1.4.0 2027-03-02",
    ]);
  });

  it("C01 the real gate admits every roster record against the replayed observation", () => {
    const res = replay(ENTRIES, { dropRetired: true });
    console.log("[C01] replay", res.status, summary(res));
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("  advisories reported: 31 (22 high, 9 moderate)\n");
    expect(res.stdout).toContain("  allowlisted (justified + dated):  31\n");
    for (const record of ROSTER) expect(res.stdout).toContain(`    - ${record.ghsa}  ${record.package.padEnd(30)} `);
    expect(res.stdout).toContain("PASS —");
  }, CASE_MS);

  it("C01 the retired advisory is unlisted against the observation as captured, and no entry is stale", () => {
    expect(ALLOWLIST.entries.filter((e: any) => RETIRED.some((r) => r.ghsa === e.ghsa))).toEqual([]);
    const res = replay(ENTRIES);
    expect(res.status).toBe(1);
    for (const record of RETIRED) {
      expect(res.stdout).toContain(`${record.ghsa} in ${record.package} (${record.range}) is NOT allowlisted.`);
    }
    expect(res.stdout).toContain(`  ${RETIRED.length} problem(s) block this build:`);
    expect(res.stdout).not.toContain("STALE");
  }, CASE_MS);
});

describe("C02 committed_binding_fields_are_mutation_sensitive", () => {
  /** Runs the gate with `mutate` applied to every roster record's entry; returns its stdout. */
  function mutated(mutate: (entry: any, record: (typeof ROSTER)[number], i: number) => any) {
    const res = replay(ENTRIES.map((entry, i) => mutate(structuredClone(entry), ROSTER[i]!, i)), { dropRetired: true });
    expect(res.replayedIds).toEqual(ROSTER.map(identity).sort());
    expect(res.status).toBe(1);
    expect(res.stdout).not.toContain("PASS —");
    return res.stdout;
  }
  const range = (record: (typeof ROSTER)[number]) => OBSERVED.get(identity(record))!.vulnerableVersions;
  const bindingLine = (record: (typeof ROSTER)[number], detail: string) =>
    `bun binding refused for ${record.ghsa} (${record.package}): ${detail}. Restore the reviewed lockfile, fix the dependency, or submit a reviewed replacement exception.`;

  it("C02 every record's GHSA, mutated, leaves its advisory unlisted and its entry stale", () => {
    const mutant = (i: number) => `GHSA-zzzz-zzzz-${String(i).padStart(4, "0")}`;
    const out = mutated((entry, _r, i) => ({ ...entry, ghsa: mutant(i) }));
    ROSTER.forEach((record, i) => {
      expect(out).toContain(`${record.ghsa} in ${record.package} (${range(record)}) is NOT allowlisted.`);
      expect(out).toContain(`allowlist entry ${mutant(i)} (${record.package}) is STALE`);
    });
  }, CASE_MS);

  it("C02 every record's package, mutated, is refused as another package", () => {
    const out = mutated((entry) => ({ ...entry, package: `${entry.package}-mutant` }));
    for (const record of ROSTER) {
      expect(out).toContain(`allowlist entry ${record.ghsa} says package "${record.package}-mutant" but the advisory is against "${record.package}".`);
    }
  }, CASE_MS);

  it("C02 every record's source, mutated, is a sources mismatch", () => {
    const out = mutated((entry) => ({ ...entry, sources: ["npm-install-bench"] }));
    for (const record of ROSTER) {
      expect(out).toContain(`allowlist entry ${record.ghsa} (${record.package}) declares sources [npm-install-bench] but the advisory was observed in [bun]. SOURCES MISMATCH`);
    }
  }, CASE_MS);

  it("C02 every record's statement, stripped, is refused", () => {
    const out = mutated((entry) => {
      delete entry.bunCopies;
      return entry;
    });
    ROSTER.forEach((record, i) => {
      expect(out).toContain(`entry[${i}] (${record.ghsa} / ${record.package}): an entry naming source "bun" must state "bunCopies"`);
    });
  }, CASE_MS);

  for (const k of [0, 1, 2, 3]) {
    it(`C02 every record's copy ${k} key, mutated, is refused`, () => {
      const out = mutated((entry) => {
        if (entry.bunCopies.length > k) entry.bunCopies[k].key += "-mutant";
        return entry;
      });
      for (const record of ROSTER) {
        const copy = record.bunCopies[k];
        if (!copy) continue;
        expect(out).toContain(bindingLine(record, `key "${copy.key}-mutant": expected ${copy.version}, observed no bun.lock row`));
        expect(out).toContain(bindingLine(record, `key "${copy.key}": expected no row (not stated), observed ${copy.version}`));
      }
    }, CASE_MS);

    it(`C02 every record's copy ${k} version, mutated, is refused`, () => {
      const out = mutated((entry) => {
        if (entry.bunCopies.length > k) entry.bunCopies[k].version += "-mutant";
        return entry;
      });
      for (const record of ROSTER) {
        const copy = record.bunCopies[k];
        if (!copy) continue;
        expect(out).toContain(bindingLine(record, `key "${copy.key}": expected ${copy.version}-mutant, observed ${copy.version}`));
      }
    }, CASE_MS);
  }

  it("C02 the copy cases reach every copy of every record", () => {
    expect(Math.max(...ROSTER.map((r) => r.bunCopies.length))).toBe(4);
    expect(SELECTED.length).toBe(ROSTER.length);
  });
});
