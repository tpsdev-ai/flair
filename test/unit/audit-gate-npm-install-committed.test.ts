// flair#3222 slice 1 — the gate over the COMMITTED npm-install exceptions,
// against observations pinned in this file (not derived from the allowlist).
import { describe, it, expect } from "bun:test";
import {
  ALLOWLIST,
  pkg,
  runGate,
  summary,
} from "../helpers/audit-npm-install-fixture.ts";

const TAR_NODE = "node_modules/tar";
const VALIDATE_NODE = "node_modules/harper/node_modules/validate.js";
const VALIDATE_GHSA = "GHSA-rv73-9c8w-jp4c";
// The root install resolves tar 8.2.2, outside the range of every advisory below, so
// it reports no tar advisory. The bun lockfile still resolves tar 7.5.22 for
// openclaw (its exact pin) and cmake-js (^7.5.6), so it reports GHSA-7c32 and
// the 7.x set. The bench install resolves tar 7.5.24 (cmake-js's ^7.5.6), which
// is outside GHSA-ph3c's range.
const TAR_GHSAS = ["GHSA-7c32-79xj-j3jp"];
// Reported by the bun lockfile (cmake-js resolves 7.5.22) but not by the bench
// install, which resolves 7.5.24.
const BUN_ONLY_TAR_GHSAS = ["GHSA-ph3c-p786-j4rp"];
const BENCH_TAR_GHSAS = [
  "GHSA-25mm-r35j-6hgm", "GHSA-3wwj-8j6r-q339", "GHSA-4pf9-5fpx-xmr6", "GHSA-6wwr-g865-f46r", "GHSA-72fp-85cc-g945",
  "GHSA-7c32-79xj-j3jp", "GHSA-98v3-7xjr-fg83", "GHSA-ffhw-4r4q-5cwv", "GHSA-gvrf-jx37-rjv5", "GHSA-hqgx-p3r3-2cfg",
  "GHSA-jmj2-9c5q-vw73", "GHSA-mhqm-9wj8-w7r4", "GHSA-mpg7-vg3p-wc3m", "GHSA-p96f-8xj2-g85p", "GHSA-qv2w-fc3h-pm27",
  "GHSA-rgjp-p5j7-w36x", "GHSA-wpwg-r92p-fjjh", "GHSA-9hmx-4f52-v64x", "GHSA-xm6h-2993-3ch9",
  "GHSA-9239-v992-p74f", "GHSA-5qxq-cgm8-6j7r", "GHSA-343g-5v7x-x325", "GHSA-9pfw-68pj-348w", "GHSA-hjrx-998g-jwmr",
  "GHSA-q375-c72j-q2hj",
  "GHSA-fv35-hr65-fh5c",
  "GHSA-qm2x-gh7j-rqqf",
  "GHSA-p4w4-63wp-74wq",
  "GHSA-844h-fxvq-x544",
  "GHSA-8282-h5g3-523j",
  "GHSA-5mp5-f8vr-fwgg",
  "GHSA-5vw7-xqq4-x9hg",
  "GHSA-2h56-6pjq-xv8m",
];
/** The day the gate is replayed on, with the allowlist history committed that day. */
const REPLAY_DAY = "2027-01-02";
const SEVERITIES: Record<string, string> = { "GHSA-p96f-8xj2-g85p": "moderate", "GHSA-9pfw-68pj-348w": "low", "GHSA-hjrx-998g-jwmr": "low", "GHSA-2h56-6pjq-xv8m": "low", "GHSA-5vw7-xqq4-x9hg": "moderate", "GHSA-5mp5-f8vr-fwgg": "moderate", "GHSA-8282-h5g3-523j": "moderate", "GHSA-844h-fxvq-x544": "moderate", "GHSA-p4w4-63wp-74wq": "moderate", "GHSA-qm2x-gh7j-rqqf": "moderate", "GHSA-fv35-hr65-fh5c": "moderate", "GHSA-q375-c72j-q2hj": "low" };
const severityOf = (ghsa: string) => SEVERITIES[ghsa] ?? "high";
const RANGES: Record<string, string> = {
  "GHSA-7c32-79xj-j3jp": "<8.0.2", "GHSA-ph3c-p786-j4rp": ">=7.0.0 <7.5.24", "GHSA-9pfw-68pj-348w": "<=8.1.2", "GHSA-hjrx-998g-jwmr": "<8.1.1",
  "GHSA-q375-c72j-q2hj": "<=8.2.0",
  "GHSA-fv35-hr65-fh5c": ">=6.1.9 <8.0.0",
  "GHSA-qm2x-gh7j-rqqf": "<=8.0.2",
  "GHSA-p4w4-63wp-74wq": "<=8.0.4",
  "GHSA-844h-fxvq-x544": "<=8.0.4",
  "GHSA-8282-h5g3-523j": "<=8.0.4",
  "GHSA-5mp5-f8vr-fwgg": "<=8.0.3",
  "GHSA-5vw7-xqq4-x9hg": ">=7.0.0 <8.1.4",
  "GHSA-2h56-6pjq-xv8m": "<=8.1.5",
};
const rangeOf = (ghsa: string) => RANGES[ghsa] ?? "<8.0.0";
const via = (ids: string[]) =>
  ids.map((g) => ({ url: `https://github.com/advisories/${g}`, title: g, severity: severityOf(g), range: rangeOf(g) }));

const COMMITTED = ALLOWLIST.entries.filter(
  (e: any) => e.package === "tar" || e.ghsa === VALIDATE_GHSA,
);

/** The observation pinned independently of the allowlist. */
const BUN = {
  tar: [...new Set([...TAR_GHSAS, ...BENCH_TAR_GHSAS, ...BUN_ONLY_TAR_GHSAS])].map((g, i) => ({ id: i + 1, url: `https://github.com/advisories/${g}`, title: g, severity: severityOf(g), vulnerable_versions: rangeOf(g) })),
  "validate.js": [{ id: 100, url: `https://github.com/advisories/${VALIDATE_GHSA}`, title: VALIDATE_GHSA, severity: "moderate", vulnerable_versions: "<=0.13.1" }],
};
const ROOT_NPM = {
  vulnerabilities: {
    "validate.js": { nodes: [VALIDATE_NODE], via: [{ url: `https://github.com/advisories/${VALIDATE_GHSA}`, title: VALIDATE_GHSA, severity: "moderate", range: "<=0.13.1" }] },
  },
};
const BENCH_NPM = { vulnerabilities: { tar: { nodes: [TAR_NODE], via: via(BENCH_TAR_GHSAS) } } };

const ROOT_TREE: [string, Record<string, unknown>][] = [
  [TAR_NODE, pkg("tar", "8.2.2")],
  ["node_modules/harper", pkg("harper", "5.4.6", ["validate.js"])],
  [VALIDATE_NODE, pkg("validate.js", "0.13.1")],
];
const BENCH_TREE: [string, Record<string, unknown>][] = [
  ["node_modules/node-llama-cpp", pkg("node-llama-cpp", "3.22.3", ["cmake-js"])],
  ["node_modules/cmake-js", pkg("cmake-js", "8.0.1", ["tar"])],
  [TAR_NODE, pkg("tar", "7.5.24")],
];

function run(over: {
  entries?: object[];
  bun?: Record<string, object[]>;
  npm?: Record<string, object>;
  rootTree?: [string, Record<string, unknown>][];
  benchTree?: [string, Record<string, unknown>][];
} = {}) {
  return runGate({
    entries: over.entries ?? COMMITTED,
    bun: over.bun ?? BUN,
    npm: over.npm ?? { "npm-install": ROOT_NPM, "npm-install-bench": BENCH_NPM },
    deps: { "npm-install": { tar: "8.2.2", harper: "5.4.6" }, "npm-install-bench": { "node-llama-cpp": "*" } },
    trees: { "npm-install": over.rootTree ?? ROOT_TREE, "npm-install-bench": over.benchTree ?? BENCH_TREE },
    today: REPLAY_DAY,
    historyDate: `${REPLAY_DAY}T12:00:00Z`,
  });
}

/** The bun-only record's introducedBy (several chains for tar; one harper-rooted chain for validate.js). */
function bunChainFor(ghsa: string, packageName: string): string | undefined {
  return ALLOWLIST.entries.find(
    (e: any) => e.ghsa === ghsa && e.package === packageName && e.sources?.includes("bun"),
  )?.introducedBy;
}

describe("the committed npm-install exceptions admit exactly the reviewed observation", () => {
  it("admits the pinned root, bench and bun observations", () => {
    const res = run();
    console.log("[committed] control", res.status, summary(res));
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("PASS —");
  }, 60_000);

  it("refuses a resolved tar node at another version", () => {
    const res = run({
      benchTree: BENCH_TREE.map(([node, manifest]) =>
        node === TAR_NODE ? [node, pkg("tar", "7.5.23")] : [node, manifest],
      ),
    });
    console.log("[committed] version mutated", res.status, summary(res));
    expect(res.status).toBe(1);
    expect(res.stdout).not.toContain("PASS —");
  }, 60_000);

  it("refuses a tar advisory reported on a node outside the declared chain", () => {
    const res = run({
      benchTree: [...BENCH_TREE, ["node_modules/unreviewed-dep/node_modules/tar", pkg("tar", "7.5.24")]],
      npm: {
        "npm-install": ROOT_NPM,
        "npm-install-bench": {
          vulnerabilities: {
            tar: { nodes: ["node_modules/unreviewed-dep/node_modules/tar"], via: via(TAR_GHSAS) },
          },
        },
      },
    });
    console.log("[committed] chain mutated", res.status, summary(res));
    expect(res.status).toBe(1);
    expect(res.stdout).not.toContain("PASS —");
  }, 60_000);

  it("refuses an advisory id that is not the committed one", () => {
    const mutated = ["GHSA-1111-1111-1111", ...TAR_GHSAS.slice(1)];
    const res = run({
      bun: { ...BUN, tar: BUN.tar.map((a, i) => (i === 0 ? { ...a, url: `https://github.com/advisories/${mutated[0]}` } : a)) },
      npm: {
        "npm-install": ROOT_NPM,
        "npm-install-bench": { vulnerabilities: { tar: { nodes: [TAR_NODE], via: via(mutated) } } },
      },
    });
    console.log("[committed] ghsa mutated", res.status, summary(res));
    expect(res.status).toBe(1);
    expect(res.stdout).not.toContain("PASS —");
  }, 60_000);

  it("refuses the advisory reported in a source no committed entry names", () => {
    const res = run({
      npm: {
        "npm-install": ROOT_NPM,
        "npm-install-bench": BENCH_NPM,
        "npm-install-n8n": { vulnerabilities: { tar: { nodes: [TAR_NODE], via: via(TAR_GHSAS) } } },
      },
    });
    console.log("[committed] source mutated", res.status, summary(res));
    expect(res.status).toBe(1);
    expect(res.stdout).not.toContain("PASS —");
  }, 60_000);

  it("refuses the advisory under a package name no committed entry names", () => {
    const res = run({
      npm: {
        "npm-install": {
          vulnerabilities: {
            ...ROOT_NPM.vulnerabilities,
            "tar-copy": { nodes: [TAR_NODE], via: [{ url: `https://github.com/advisories/${TAR_GHSAS[0]}`, title: TAR_GHSAS[0], severity: "high", range: "<8.0.2" }] },
          },
        },
        "npm-install-bench": BENCH_NPM,
      },
    });
    console.log("[committed] package mutated", res.status, summary(res));
    expect(res.status).toBe(1);
    expect(res.stdout).not.toContain("PASS —");
  }, 60_000);

  it("refuses committed npm-install records with their bindings stripped", () => {
    const stripped = COMMITTED.map((e: any) =>
      e.sources?.length === 1 && e.sources[0] === "npm-install"
        ? { ...e, version: undefined, introducedBy: bunChainFor(e.ghsa, e.package) ?? e.introducedBy }
        : e,
    );
    const res = run({ entries: stripped });
    console.log("[committed] bindings stripped", res.status, summary(res));
    expect(res.status).toBe(1);
    expect(res.stdout).toContain(
      'allowlist is malformed — entry[1] (GHSA-rv73-9c8w-jp4c / validate.js): an npm-install exception must declare the exact "version" it was reviewed at',
    );
    expect(res.stdout).not.toContain("PASS —");
  }, 60_000);
});
