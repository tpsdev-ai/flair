// flair#3222 slice 2 — each Bun exception is bound to the bun.lock rows it states.
// Case ids (B01, B03, B04, B05, B09) group the cases by the rule they check.
import { describe, it, expect } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ALLOWLIST,
  REPO_BUN_LOCK,
  REPO_ROOT,
  pkg,
  runGate,
  summary,
  type GateOptions,
} from "../helpers/audit-npm-install-fixture.ts";
// @ts-expect-error — plain .mjs helper, no type declarations by design.
import { bunBindingProblems, bunLockInventory, readBunLock, validateAllowlist } from "../../scripts/audit-gate.mjs";
// @ts-expect-error — plain .mjs helper, no type declarations by design.
import { parseJsonText } from "../../scripts/lib/audit-jsonc.mjs";

const TODAY = "2026-12-05";
const HISTORY = `${TODAY}T12:00:00Z`;
const REMEDY = "Restore the reviewed lockfile, fix the dependency, or submit a reviewed replacement exception.";
const PASS = "PASS —";
const CASE_MS = 40_000;
/** bun.lock as captured for the committed-entry test (test/fixtures/audit-bun-observation). */
const OBSERVED_LOCK = readFileSync(join(REPO_ROOT, "test/fixtures/audit-bun-observation/bun.lock.txt"), "utf8");

/** `text` with `find` replaced; throws when `find` is absent, so a variant cannot silently equal its base. */
function variant(text: string, find: string, replace: string): string {
  if (!text.includes(find)) throw new Error(`variant anchor not found: ${find}`);
  return text.replace(find, replace);
}

/** An inventory as plain objects, for literal comparison. */
const plain = (inventory: { rows: Map<string, unknown>; byPackage: Map<string, unknown> }) => ({
  rows: Object.fromEntries(inventory.rows),
  byPackage: Object.fromEntries(inventory.byPackage),
});

// ─── B01 lock_input_contract ─────────────────────────────────────────────────

/**
 * Today's bun.lock skeleton: a trustedDependencies array, overrides with an
 * npm: alias and a nested map, a root workspace without a version and a named
 * workspace with one, a workspace row, an alias-keyed row, a nested row and
 * empty metadata. An integrity string holds comment-like text.
 */
const SKELETON = `{
  "lockfileVersion": 3,
  "configVersion": 1,
  "workspaces": {
    "": {
      "name": "fixture-root",
      "dependencies": {
        "pkg-a": "1.0.0",
        "tar": "8.0.2",
      },
    },
    "packages/ws-a": {
      "name": "@fixture/ws-a",
      "version": "0.1.0",
      "dependencies": {
        "zod": "^4.0.0",
      },
    },
  },
  "trustedDependencies": [
    "pkg-a",
  ],
  "overrides": {
    "alias-a": "npm:pkg-a@1.0.0",
    "parent-a": {
      "zod": "3.25.67",
    },
    "tar": "8.0.2",
  },
  "packages": {
    "@fixture/ws-a": ["@fixture/ws-a@workspace:packages/ws-a"],

    "alias-a": ["pkg-a@1.0.0", "", {}, "sha512-AA//BB/*CC*/=="],

    "parent-a": ["parent-a@2.0.0", "", { "dependencies": { "zod": "3.25.67" } }, "sha512-DD"],

    "parent-a/zod": ["zod@3.25.67", "", {}, "sha512-EE"],

    "pkg-a": ["pkg-a@1.0.0", "", { "dependencies": { "tar": "^8.0.0" } }, "sha512-FF"],

    "tar": ["tar@8.0.2", "", {}, "sha512-GG"],

    "zod": ["zod@4.6.7", "", {}, "sha512-HH"],
  }
}
`;

/** SKELETON's inventory, written out independently of the reader. */
const SKELETON_INVENTORY = {
  rows: {
    "@fixture/ws-a": { name: "@fixture/ws-a", workspace: "packages/ws-a" },
    "alias-a": { name: "pkg-a", version: "1.0.0" },
    "parent-a": { name: "parent-a", version: "2.0.0" },
    "parent-a/zod": { name: "zod", version: "3.25.67" },
    "pkg-a": { name: "pkg-a", version: "1.0.0" },
    tar: { name: "tar", version: "8.0.2" },
    zod: { name: "zod", version: "4.6.7" },
  },
  byPackage: {
    "pkg-a": [{ key: "alias-a", version: "1.0.0" }, { key: "pkg-a", version: "1.0.0" }],
    "parent-a": [{ key: "parent-a", version: "2.0.0" }],
    zod: [{ key: "parent-a/zod", version: "3.25.67" }, { key: "zod", version: "4.6.7" }],
    tar: [{ key: "tar", version: "8.0.2" }],
  },
};

describe("B01 lock_input_contract: the JSON reader", () => {
  it("B01 keeps comment-like text inside strings", () => {
    expect(parseJsonText(SKELETON, { jsonc: true }).packages["alias-a"][3]).toBe("sha512-AA//BB/*CC*/==");
    expect(parseJsonText('{"a":"x//y,}"}').a).toBe("x//y,}");
  });

  it("B01 accepts comments and trailing commas in bun.lock mode only", () => {
    const text = '{\n  // line\n  "a": [1, /* block */ 2,],\n  "b": {"c": 3,},\n}';
    expect(parseJsonText(text, { jsonc: true })).toEqual({ a: [1, 2], b: { c: 3 } });
    for (const strict of ['{"a":1,}', "[1,]", '{"a":1 // c\n}', '{"a":/* c */1}']) {
      expect(() => parseJsonText(strict)).toThrow(/expected|unexpected/);
    }
  });

  it("B01 refuses duplicate keys, compared after decoding, in nested objects too", () => {
    expect(parseJsonText('{"a":1,"b":{"a":2}}')).toEqual({ a: 1, b: { a: 2 } });
    for (const text of ['{"a":1,"a":2}', '{"a":1,"\\u0061":2}', '{"x":[{"k":1,"\\u006b":2}]}']) {
      for (const jsonc of [false, true]) {
        let code = "";
        try {
          parseJsonText(text, { jsonc });
        } catch (e) {
          code = (e as { code: string }).code;
        }
        expect(code).toBe("DUPLICATE_KEY");
      }
    }
  });

  it("B01 refuses a value at a depth above 256, counting the top-level value as depth 0", () => {
    expect(parseJsonText(`${"[".repeat(256)}${"]".repeat(256)}`)).toBeDefined();
    expect(() => parseJsonText(`${"[".repeat(300)}${"]".repeat(300)}`)).toThrow("nesting deeper than 256");
    const outcome = (text: string) => {
      try {
        parseJsonText(text);
        return "accepted";
      } catch (e) {
        const message = (e as Error).message;
        return message.includes("nesting deeper than 256") ? "refused: nesting deeper than 256" : `other error: ${message}`;
      }
    };
    expect({
      "256 arrays around a scalar": outcome(`${"[".repeat(256)}1${"]".repeat(256)}`),
      "257 nested empty arrays": outcome(`${"[".repeat(257)}${"]".repeat(257)}`),
      "257 nested objects ending in {}": outcome(`${'{"a":'.repeat(256)}{}${"}".repeat(256)}`),
      "257 arrays around a scalar": outcome(`${"[".repeat(257)}1${"]".repeat(257)}`),
      "257 nested objects around a scalar": outcome(`${'{"a":'.repeat(257)}1${"}".repeat(257)}`),
    }).toEqual({
      "256 arrays around a scalar": "accepted",
      "257 nested empty arrays": "accepted",
      "257 nested objects ending in {}": "accepted",
      "257 arrays around a scalar": "refused: nesting deeper than 256",
      "257 nested objects around a scalar": "refused: nesting deeper than 256",
    });
  });

  it("B01 reads a JSON-parsable text to the value JSON.parse gives", () => {
    const text = '{"__proto__":{"x":1},"s":"\\u00e9\\n\\"","n":-1.5e3,"l":[true,false,null]}';
    const value = parseJsonText(text);
    expect(value).toEqual(JSON.parse(text));
    expect(Object.hasOwn(value, "__proto__")).toBe(true);
  });
});

describe("B01 lock_input_contract: the lockfile check", () => {
  it("B01 refuses when it cannot check for bun.lockb", () => {
    // A regular file as the root: looking for bun.lockb under it fails with ENOTDIR, not ENOENT.
    const root = join(REPO_ROOT, "package.json");
    expect(() => readBunLock(root)).toThrow(`cannot check for ${join(root, "bun.lockb")}: ENOTDIR`);
  });
});

describe("B01 lock_input_contract: the accepted grammar", () => {
  it("B01 acceptance control: today's skeleton gives exactly its rows; overrides and workspace declarations add none", () => {
    expect(plain(bunLockInventory(SKELETON))).toEqual(SKELETON_INVENTORY);
  });

  it("B01 the same skeleton with comments gives the same inventory", () => {
    const commented = variant(SKELETON, '  "packages": {\n', '  // rows\n  "packages": { /* keyed */\n');
    expect(plain(bunLockInventory(commented))).toEqual(SKELETON_INVENTORY);
  });

  it("B01 the repository's bun.lock reads with 1267 registry rows and 11 workspace rows", () => {
    const inventory = bunLockInventory(REPO_BUN_LOCK);
    const rows = [...inventory.rows.values()] as { version?: string; workspace?: string }[];
    expect(rows.filter((r) => r.version !== undefined).length).toBe(1267);
    expect(rows.filter((r) => r.workspace !== undefined).length).toBe(11);
  });
});

/** Lock variants the gate refuses, each with the refusal it must print. */
const LOCK_REFUSALS: [string, string, string][] = [
  ["a syntax error", SKELETON.slice(0, -10), "bun.lock is not valid JSONC: "],
  ["a duplicate row key", variant(SKELETON, '    "zod": ["zod@4.6.7"', '    "tar": ["tar@8.0.2", "", {}, "sha512-GG"],\n    "zod": ["zod@4.6.7"'), 'bun.lock has a duplicate key: duplicate key "tar"'],
  ["an escaped duplicate row key", variant(SKELETON, '    "zod": ["zod@4.6.7"', '    "t\\u0061r": ["tar@8.0.2", "", {}, "sha512-GG"],\n    "zod": ["zod@4.6.7"'), 'bun.lock has a duplicate key: duplicate key "tar"'],
  ["lockfileVersion 1", variant(SKELETON, '"lockfileVersion": 3', '"lockfileVersion": 1'), "bun.lock has the unsupported lockfileVersion 1 (expected 3)"],
  ["lockfileVersion as a string", variant(SKELETON, '"lockfileVersion": 3', '"lockfileVersion": "3"'), 'bun.lock has the unsupported lockfileVersion "3" (expected 3)'],
  ["no lockfileVersion", variant(SKELETON, '  "lockfileVersion": 3,\n', ""), "bun.lock has the unsupported lockfileVersion undefined (expected 3)"],
  ["configVersion 0", variant(SKELETON, '"configVersion": 1', '"configVersion": 0'), "bun.lock has the unsupported configVersion 0 (expected 1)"],
  ["no configVersion", variant(SKELETON, '  "configVersion": 1,\n', ""), "bun.lock has the unsupported configVersion undefined (expected 1)"],
  ["a top-level array", "[]", "bun.lock must be an object (found an array)"],
  ["an unknown top-level key", variant(SKELETON, '  "overrides": {', '  "patchedDependencies": { "tar@8.0.2": "patches/tar.patch" },\n  "overrides": {'), 'bun.lock has the unsupported top-level key "patchedDependencies"'],
  ["a repeated top-level key", variant(SKELETON, '  "trustedDependencies": [', '  "workspaces": [],\n  "trustedDependencies": ['), 'bun.lock has a duplicate key: duplicate key "workspaces"'],
  ["workspaces that are not an object", SKELETON.replace(/"workspaces": \{[\s\S]*?\n  \},\n/, '"workspaces": [],\n'), 'bun.lock "workspaces" must be an object (found an array)'],
  ["no root workspace", variant(SKELETON, '    "": {\n      "name": "fixture-root",', '    "packages/root": {\n      "name": "fixture-root",\n      "version": "1.0.0",'), 'bun.lock "workspaces" has no root ("") workspace'],
  ["a workspace without a name", variant(SKELETON, '      "name": "fixture-root",\n', ""), 'bun.lock workspace "" must be an object with a non-blank "name"'],
  ["a named workspace without a version", variant(SKELETON, '      "version": "0.1.0",\n', ""), 'bun.lock workspace "packages/ws-a" must have a non-blank "version"'],
  ["trustedDependencies that are not an array", variant(SKELETON, '  "trustedDependencies": [\n    "pkg-a",\n  ],', '  "trustedDependencies": "pkg-a",'), 'bun.lock "trustedDependencies" must be an array of package names (found a string)'],
  ["a trustedDependencies item that is not a package name", variant(SKELETON, '    "pkg-a",\n  ],', '    "pkg-a",\n    7,\n  ],'), 'bun.lock "trustedDependencies" must be an array of package names (found an array)'],
  ["an overrides value that is not a spec", variant(SKELETON, '"tar": "8.0.2",\n  },\n  "packages"', '"tar": 8,\n  },\n  "packages"'), 'bun.lock "overrides" must map package names to spec strings or to maps of them'],
  ["packages as an array", SKELETON.replace(/"packages": \{[\s\S]*\n  \}\n\}/, '"packages": []\n}'), 'bun.lock "packages" must be an object (found an array)'],
  ["a row that is not an array", variant(SKELETON, '"tar": ["tar@8.0.2", "", {}, "sha512-GG"]', '"tar": { "version": "8.0.2" }'), 'bun.lock packages row "tar" has an unsupported shape (an object with keys version)'],
  ["an array-like object row", variant(SKELETON, '"tar": ["tar@8.0.2", "", {}, "sha512-GG"]', '"tar": { "0": "tar@8.0.2", "1": "", "2": {}, "3": "sha512-GG", "length": 4 }'), 'bun.lock packages row "tar" has an unsupported shape (an object with keys 0, 1, 2, 3, length)'],
  ["a three-element row", variant(SKELETON, '"tar": ["tar@8.0.2", "", {}, "sha512-GG"]', '"tar": ["tar@github:owner/tar#abc", {}, "owner-tar-abc"]'), 'bun.lock packages row "tar" has an unsupported shape (a 3-element array)'],
  ["a five-element (patched) row", variant(SKELETON, '"tar": ["tar@8.0.2", "", {}, "sha512-GG"]', '"tar": ["tar@8.0.2", "", {}, "sha512-GG", "patches/tar.patch"]'), 'bun.lock packages row "tar" has an unsupported shape (a 5-element array)'],
  ["a row whose first element is not text", variant(SKELETON, '"tar": ["tar@8.0.2", "", {}, "sha512-GG"]', '"tar": [8, "", {}, "sha512-GG"]'), 'bun.lock packages row "tar" has an unsupported shape (a 4-element array)'],
  ["a row with no @", variant(SKELETON, '"tar": ["tar@8.0.2"', '"tar": ["tar-8.0.2"'), 'bun.lock packages row "tar" names no package@resolution in "tar-8.0.2"'],
  ["a row whose name is not a package name", variant(SKELETON, '"tar": ["tar@8.0.2"', '"tar": ["tar@npm:other@8.0.2"'), 'bun.lock packages row "tar" names no package@resolution in "tar@npm:other@8.0.2"'],
  ["a non-empty second field", variant(SKELETON, '"tar": ["tar@8.0.2", ""', '"tar": ["tar@8.0.2", "https://registry.example/tar.tgz"'), 'bun.lock packages row "tar" has the second field "https://registry.example/tar.tgz" (expected "")'],
  ["metadata that is not an object", variant(SKELETON, '"tar": ["tar@8.0.2", "", {}', '"tar": ["tar@8.0.2", "", []'), 'bun.lock packages row "tar" has metadata that is not an object (found an array)'],
  ["a blank integrity", variant(SKELETON, '"sha512-GG"', '""'), 'bun.lock packages row "tar" has no integrity string'],
  ["a range resolution", variant(SKELETON, '"tar": ["tar@8.0.2"', '"tar": ["tar@^8.0.0"'), 'bun.lock packages row "tar" resolves "tar@^8.0.0", which is not an exact registry version'],
  ["a tarball resolution", variant(SKELETON, '"tar": ["tar@8.0.2"', '"tar": ["tar@https://registry.example/tar.tgz"'), 'bun.lock packages row "tar" resolves "tar@https://registry.example/tar.tgz", which is not an exact registry version'],
  ["a one-element row that is not a workspace", variant(SKELETON, '"tar": ["tar@8.0.2", "", {}, "sha512-GG"]', '"tar": ["tar@8.0.2"]'), 'bun.lock packages row "tar" is a one-element row that is not a workspace reference ("tar@8.0.2")'],
  ["a workspace row whose path is not a workspace", variant(SKELETON, '"@fixture/ws-a@workspace:packages/ws-a"', '"@fixture/ws-a@workspace:packages/ws-b"'), 'bun.lock packages row "@fixture/ws-a" references workspace "packages/ws-b", which bun.lock "workspaces" does not have'],
  ["a workspace row whose name is not that workspace's", variant(SKELETON, '"@fixture/ws-a@workspace:packages/ws-a"', '"@fixture/ws-z@workspace:packages/ws-a"'), 'bun.lock packages row "@fixture/ws-a" names "@fixture/ws-z", but workspace "packages/ws-a" is "@fixture/ws-a"'],
];

describe("B01 lock_input_contract: the gate refuses the lock before matching", () => {
  function expectLockRefusal(res: ReturnType<typeof runGate>, reason: string) {
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("DEPENDENCY AUDIT GATE: FAILED TO READ bun.lock");
    expect(res.stderr).toContain(reason);
    // Nothing is printed before matching, so no advisory was counted or admitted.
    expect(res.stdout).toBe("");
  }
  const gate = (over: Partial<GateOptions>) =>
    runGate({ entries: [], bun: {}, today: TODAY, historyDate: HISTORY, ...over });

  it("B01 control: the skeleton passes with an empty Bun report", () => {
    const res = gate({ lock: SKELETON });
    console.log("[B01] control", res.status, summary(res));
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(PASS);
  }, CASE_MS);

  for (const [name, lock, reason] of LOCK_REFUSALS) {
    it(`B01 refuses ${name}`, () => {
      expectLockRefusal(gate({ lock }), reason);
    }, CASE_MS);
  }

  // The reason after "cannot read <path>: " is the runtime's own error text.
  const CANNOT_READ = /cannot read \S*\/bun\.lock: /;

  it("B01 refuses a missing bun.lock", () => {
    const res = gate({ lock: null });
    expectLockRefusal(res, "cannot read ");
    expect(res.stderr).toMatch(CANNOT_READ);
  }, CASE_MS);

  it("B01 refuses an unreadable bun.lock", () => {
    const res = gate({ lock: null, after: (root) => mkdirSync(join(root, "bun.lock")) });
    expectLockRefusal(res, "cannot read ");
    expect(res.stderr).toMatch(CANNOT_READ);
  }, CASE_MS);

  it("B01 refuses a bun.lockb beside a valid bun.lock", () => {
    const res = gate({ lock: SKELETON, after: (root) => writeFileSync(join(root, "bun.lockb"), "binary") });
    expectLockRefusal(res, "/bun.lockb is present; the gate reads only the text bun.lock and refuses a binary lockfile beside it");
  }, CASE_MS);

  it("B01 reads bun.lock at the repository root, not the working directory", () => {
    const cwdLock = (root: string) => {
      mkdirSync(join(root, "elsewhere"));
      writeFileSync(join(root, "elsewhere", "bun.lock"), "not a lock");
    };
    const good = gate({ lock: SKELETON, after: cwdLock, cwd: (root) => join(root, "elsewhere") });
    expect(good.status).toBe(0);
    expect(good.stdout).toContain(PASS);
    const bad = gate({
      lock: null,
      after: (root) => {
        mkdirSync(join(root, "elsewhere"));
        writeFileSync(join(root, "elsewhere", "bun.lock"), SKELETON);
      },
      cwd: (root) => join(root, "elsewhere"),
    });
    expectLockRefusal(bad, "cannot read ");
    expect(bad.stderr).toMatch(CANNOT_READ);
  }, CASE_MS);

  it("B01 admits nothing when the lock is refused, though a covering entry and its advisory are present", () => {
    const entry = ALLOWLIST.entries.find((e: any) => e.ghsa === "GHSA-rv73-9c8w-jp4c" && e.sources?.[0] === "bun");
    const bun = { "validate.js": [{ id: 1, url: "https://github.com/advisories/GHSA-rv73-9c8w-jp4c", title: "t", severity: "moderate", vulnerable_versions: "<=0.13.1" }] };
    expect(gate({ entries: [entry], bun }).status).toBe(0);
    expectLockRefusal(gate({ entries: [entry], bun, lock: REPO_BUN_LOCK.slice(0, 2000) }), "bun.lock is not valid JSONC: ");
  }, CASE_MS);
});

// ─── B03 every_bun_entry_requires_a_valid_statement ──────────────────────────

const BUN_ENTRY = {
  ghsa: "GHSA-aaaa-bbbb-cccc",
  package: "pkg-a",
  severity: "high",
  class: "remediation-available",
  sources: ["bun"],
  bunCopies: [{ key: "pkg-a", version: "1.0.0" }, { key: "alias-a", version: "1.0.0" }],
  approvedBy: "reviewer-a",
  introducedBy: "fixture-root -> pkg-a",
  reason: "Fixture entry for the bun binding tests.",
  added: "2026-12-01",
  expires: "2027-01-15",
  removeWhen: "the fixture resolves a patched pkg-a",
};
const WHERE = "entry[0] (GHSA-aaaa-bbbb-cccc / pkg-a): ";
const schema = (entry: object): string[] =>
  validateAllowlist({ policy: ALLOWLIST.policy, entries: [entry] }, new Date(`${TODAY}T00:00:00Z`));
const MISSING = `${WHERE}an entry naming source "bun" must state "bunCopies", a non-empty array of {"key", "version"}: the bun.lock rows it was reviewed against`;

describe("B03 every_bun_entry_requires_a_valid_statement", () => {
  it("B03 control: a well-formed statement has no problems", () => {
    expect(schema(BUN_ENTRY)).toEqual([]);
  });

  const cases: [string, Record<string, unknown>, string][] = [
    ["a missing statement", { bunCopies: undefined }, MISSING],
    ["an empty statement", { bunCopies: [] }, MISSING],
    ["a statement that is not an array", { bunCopies: { key: "pkg-a", version: "1.0.0" } }, MISSING],
    ["an item that is not an object", { bunCopies: [null] }, `${WHERE}"bunCopies[0]" must be an object with exactly "key" and "version"`],
    ["an item with an extra member", { bunCopies: [{ key: "pkg-a", version: "1.0.0", path: "x" }] }, `${WHERE}"bunCopies[0]" must be an object with exactly "key" and "version"`],
    ["an item with a misspelled key", { bunCopies: [{ kye: "pkg-a", version: "1.0.0" }] }, `${WHERE}"bunCopies[0]" must be an object with exactly "key" and "version"`],
    ["an item with a misspelled version", { bunCopies: [{ key: "pkg-a", versoin: "1.0.0" }] }, `${WHERE}"bunCopies[0]" must be an object with exactly "key" and "version"`],
    ["an item without a version", { bunCopies: [{ key: "pkg-a" }] }, `${WHERE}"bunCopies[0]" must be an object with exactly "key" and "version"`],
    ["an empty key", { bunCopies: [{ key: "", version: "1.0.0" }] }, `${WHERE}"bunCopies[0]".key must be a non-blank bun.lock row key`],
    ["a blank key", { bunCopies: [{ key: "  ", version: "1.0.0" }] }, `${WHERE}"bunCopies[0]".key must be a non-blank bun.lock row key`],
    ["a key that is not a string", { bunCopies: [{ key: 7, version: "1.0.0" }] }, `${WHERE}"bunCopies[0]".key must be a non-blank bun.lock row key`],
    ["a duplicate key", { bunCopies: [{ key: "pkg-a", version: "1.0.0" }, { key: "pkg-a", version: "1.0.0" }] }, `${WHERE}"bunCopies[1]".key "pkg-a" is stated twice`],
    ["a caret range", { bunCopies: [{ key: "pkg-a", version: "^1.0.0" }] }, `${WHERE}"bunCopies[0]".version must be an exact version, not "^1.0.0"`],
    ["a comparator range", { bunCopies: [{ key: "pkg-a", version: ">=1.0.0" }] }, `${WHERE}"bunCopies[0]".version must be an exact version, not ">=1.0.0"`],
    ["an x-range", { bunCopies: [{ key: "pkg-a", version: "1.x" }] }, `${WHERE}"bunCopies[0]".version must be an exact version, not "1.x"`],
    ["a v-prefixed version", { bunCopies: [{ key: "pkg-a", version: "v1.0.0" }] }, `${WHERE}"bunCopies[0]".version must be an exact version, not "v1.0.0"`],
    ["a padded version", { bunCopies: [{ key: "pkg-a", version: " 1.0.0" }] }, `${WHERE}"bunCopies[0]".version must be an exact version, not " 1.0.0"`],
    ["a numeric version", { bunCopies: [{ key: "pkg-a", version: 1 }] }, `${WHERE}"bunCopies[0]".version must be an exact version, not 1`],
    ["mixed sources", { sources: ["bun", "npm-install-bench"] }, `${WHERE}an entry naming source "bun" must have sources exactly ["bun"]; give each other source its own entry.`],
    ["vendor-pinned on bun", { class: "vendor-pinned" }, `${WHERE}class "vendor-pinned" cannot cover source "bun"`],
  ];
  for (const [name, change, problem] of cases) {
    it(`B03 refuses ${name}`, () => {
      const problems = schema({ ...BUN_ENTRY, ...change });
      expect(problems.some((p) => p.startsWith(problem))).toBe(true);
    });
  }

  it("B03 a known class with no statement gets the statement refusal and no class refusal", () => {
    const problems = schema({ ...BUN_ENTRY, class: "no-patch-published", bunCopies: undefined });
    expect(problems).toEqual([MISSING]);
  });

  it("B03 an unknown class is refused as a class, separately from the statement", () => {
    expect(schema({ ...BUN_ENTRY, class: "future-class" })).toEqual([
      `${WHERE}unknown class "future-class" (expected one of no-patch-published, vendor-pinned, remediation-available)`,
    ]);
    expect(schema({ ...BUN_ENTRY, class: "future-class", bunCopies: undefined })).toEqual([
      `${WHERE}unknown class "future-class" (expected one of no-patch-published, vendor-pinned, remediation-available)`,
      MISSING,
    ]);
  });
});

describe("B03 duplicate properties in the raw allowlist are refused before JSON.parse", () => {
  const ENTRY = ALLOWLIST.entries.find((e: any) => e.ghsa === "GHSA-rv73-9c8w-jp4c" && e.sources?.[0] === "bun");
  const BUN = { "validate.js": [{ id: 1, url: "https://github.com/advisories/GHSA-rv73-9c8w-jp4c", title: "t", severity: "moderate", vulnerable_versions: "<=0.13.1" }] };
  const text = (entry: string) => `{"policy":${JSON.stringify(ALLOWLIST.policy)},"entries":[${entry}]}`;
  const entryText = JSON.stringify(ENTRY);
  const copies = '"bunCopies":[{"key":"harper/validate.js","version":"0.13.1"}]';
  const run = (allowlistText: string) =>
    runGate({ entries: [], allowlistText, bun: BUN, today: TODAY, historyDate: HISTORY });

  it("B03 control: the entry's text passes", () => {
    const res = run(text(entryText));
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(PASS);
  }, CASE_MS);

  const duplicates: [string, string, string][] = [
    ["a repeated bunCopies", variant(entryText, copies, `${copies},"bunCopies":[{"key":"other","version":"1.0.0"}]`), "bunCopies"],
    ["a repeated key inside a bunCopies item", variant(entryText, copies, '"bunCopies":[{"key":"harper/validate.js","key":"other","version":"0.13.1"}]'), "key"],
    ["an escaped repeat of key inside a bunCopies item", variant(entryText, copies, '"bunCopies":[{"key":"harper/validate.js","\\u006bey":"other","version":"0.13.1"}]'), "key"],
    ["a repeated version inside a bunCopies item", variant(entryText, copies, '"bunCopies":[{"key":"harper/validate.js","version":"0.13.1","version":"0.13.0"}]'), "version"],
  ];
  for (const [name, entry, key] of duplicates) {
    it(`B03 refuses ${name}`, () => {
      const res = run(text(entry));
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("DEPENDENCY AUDIT GATE: FAILED TO RUN");
      expect(res.stderr).toContain(`.github/audit-allowlist.json has a duplicate key: duplicate key "${key}"`);
      expect(res.stdout).toBe("");
    }, CASE_MS);
  }

  it("B03 refuses a repeated top-level entries", () => {
    const res = run(`{"policy":${JSON.stringify(ALLOWLIST.policy)},"entries":[],"entries":[${entryText}]}`);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('.github/audit-allowlist.json has a duplicate key: duplicate key "entries"');
  }, CASE_MS);
});

// ─── B04 complete_row_set_equality ───────────────────────────────────────────

/** The observed lock's inventory, read on first use so a reader fault fails the cases that use it, not the file. */
let observedInventory: { rows: Map<string, any>; byPackage: Map<string, any> } | undefined;
const observed = () => (observedInventory ??= bunLockInventory(OBSERVED_LOCK))!;
const TAR = [
  { key: "tar", version: "8.0.2" },
  { key: "cmake-js/tar", version: "7.5.22" },
  { key: "openclaw/tar", version: "7.5.22" },
  { key: "openclaw-supported/tar", version: "7.5.22" },
];
const MINIMATCH = [
  { key: "minimatch", version: "10.2.6" },
  { key: "@earendil-works/pi-coding-agent/minimatch", version: "10.2.5" },
  { key: "glob/minimatch", version: "10.2.5" },
  { key: "harper/minimatch", version: "11.0.13" },
];
const GLOB = [
  { key: "glob", version: "13.0.6" },
  { key: "harper/glob", version: "14.0.9" },
];
const FASTIFY = [{ key: "harper/@fastify/static", version: "10.1.12" }];
const GHSA = "GHSA-aaaa-bbbb-cccc";
const differs = (pkgName: string, detail: string) => `bun binding refused for ${GHSA} (${pkgName}): ${detail}. ${REMEDY}`;
/** bunBindingProblems for an advisory against `pkgName` with `range`, and a statement of `copies`. */
const bind = (pkgName: string, copies: unknown, range = "<99999.0.0", inventory = observed()): string[] =>
  bunBindingProblems(
    { ghsa: GHSA, package: pkgName, vulnerableVersions: range, source: "bun" },
    { ghsa: GHSA, package: pkgName, bunCopies: copies },
    inventory,
  );
const unstated = (pkgName: string, key: string, version: string) =>
  differs(pkgName, `key ${JSON.stringify(key)}: expected no row (not stated), observed ${version}`);

describe("B04 complete_row_set_equality", () => {
  it("B04 the observed lock's tar rows are exactly the four tar copies", () => {
    expect(observed().byPackage.get("tar")).toEqual(TAR);
    expect(observed().byPackage.get("minimatch")).toEqual(MINIMATCH);
  });

  it("B04 control: the complete statement binds, in either order", () => {
    expect(bind("tar", TAR)).toEqual([]);
    expect(bind("tar", [...TAR].reverse())).toEqual([]);
    expect(bind("minimatch", MINIMATCH)).toEqual([]);
  });

  it("B04 one shared row needs one item", () => {
    // validate.js has one row however many packages depend on it.
    expect(bind("validate.js", [{ key: "harper/validate.js", version: "0.13.1" }])).toEqual([]);
  });

  it("B04 refuses a statement missing a row, in each direction", () => {
    expect(bind("tar", TAR.filter((c) => c.key !== "cmake-js/tar"))).toEqual([unstated("tar", "cmake-js/tar", "7.5.22")]);
    expect(bind("tar", [...TAR, { key: "node-llama-cpp/tar", version: "7.5.22" }])).toEqual([
      differs("tar", 'key "node-llama-cpp/tar": expected 7.5.22, observed no bun.lock row'),
    ]);
  });

  it("B04 keeps distinct keys at one version distinct (no version-only collapse)", () => {
    expect(bind("tar", [{ key: "tar", version: "8.0.2" }, { key: "cmake-js/tar", version: "7.5.22" }])).toEqual([
      unstated("tar", "openclaw/tar", "7.5.22"),
      unstated("tar", "openclaw-supported/tar", "7.5.22"),
    ]);
    const swapped = [{ key: "tar", version: "7.5.22" }, { key: "cmake-js/tar", version: "8.0.2" }, ...TAR.slice(2)];
    expect(bind("tar", swapped)).toEqual([
      differs("tar", 'key "tar": expected 7.5.22, observed 8.0.2'),
      differs("tar", 'key "cmake-js/tar": expected 8.0.2, observed 7.5.22'),
    ]);
  });

  it("B04 takes the package from the row's tuple, not its key: alias-keyed rows count", () => {
    const openclaw = [{ key: "openclaw", version: "2026.9.6" }, { key: "openclaw-supported", version: "2026.9.6" }];
    expect(bind("openclaw", openclaw)).toEqual([]);
    expect(bind("openclaw", openclaw.slice(0, 1))).toEqual([unstated("openclaw", "openclaw-supported", "2026.9.6")]);
    const empty = [{ key: "@harperfast/fulltext", version: "1.0.0" }, { key: "harper/react-native-fs", version: "1.0.0" }];
    expect(bind("empty-npm-package", empty)).toEqual([]);
    expect(bind("empty-npm-package", empty.slice(1))).toEqual([unstated("empty-npm-package", "@harperfast/fulltext", "1.0.0")]);
  });

  it("B04 splits a scoped tuple at its last @, and keeps nested scoped keys whole", () => {
    const noble = [{ key: "harper/@noble/hashes", version: "1.8.0" }, { key: "harper/easy-ocsp/pkijs/@noble/hashes", version: "1.4.0" }];
    expect(bind("@noble/hashes", noble)).toEqual([]);
    expect(bind("@noble/hashes", noble.slice(0, 1))).toEqual([unstated("@noble/hashes", "harper/easy-ocsp/pkijs/@noble/hashes", "1.4.0")]);
    const pkijs = [{ key: "harper/pkijs", version: "3.4.3" }, { key: "harper/easy-ocsp/pkijs", version: "3.4.0" }];
    expect(bind("pkijs", pkijs)).toEqual([]);
    expect(bind("@fastify/static", FASTIFY)).toEqual([]);
  });

  it("B04 counts nested and platform rows (no platform filter)", () => {
    const metal = [
      { key: "@node-llama-cpp/mac-arm64-metal", version: "3.22.3" },
      { key: "harper-fabric-embeddings/@node-llama-cpp/mac-arm64-metal", version: "3.18.1" },
    ];
    expect(bind("@node-llama-cpp/mac-arm64-metal", metal)).toEqual([]);
    expect(bind("@node-llama-cpp/mac-arm64-metal", metal.slice(0, 1))).toEqual([
      unstated("@node-llama-cpp/mac-arm64-metal", "harper-fabric-embeddings/@node-llama-cpp/mac-arm64-metal", "3.18.1"),
    ]);
    expect(bind("minimatch", MINIMATCH.filter((c) => c.key !== "glob/minimatch"))).toEqual([unstated("minimatch", "glob/minimatch", "10.2.5")]);
  });

  it("B04 counts development-only rows (no development filter)", () => {
    const ts = [{ key: "typescript", version: "5.9.3" }, { key: "openclaw/typescript", version: "6.0.3" }, { key: "openclaw-supported/typescript", version: "6.0.3" }];
    expect(bind("typescript", ts)).toEqual([]);
    expect(bind("typescript", ts.slice(1))).toEqual([unstated("typescript", "typescript", "5.9.3")]);
  });

  it("B04 counts rows outside the vulnerable range (no range filter)", () => {
    expect(bind("tar", TAR.filter((c) => c.key !== "tar"), "<8.0.0")).toEqual([unstated("tar", "tar", "8.0.2")]);
  });

  it("B04 does not match neighbouring package names", () => {
    expect(bind("tar", [...TAR, { key: "tar-fs", version: "3.1.3" }])).toEqual([
      differs("tar", 'key "tar-fs": expected tar@3.1.3, observed tar-fs@3.1.3, wrong resolved package'),
    ]);
    expect(bind("tar", [...TAR, { key: "tar-stream", version: "3.2.0" }])).toEqual([
      differs("tar", 'key "tar-stream": expected tar@3.2.0, observed tar-stream@3.2.0, wrong resolved package'),
    ]);
    expect(bind("glob", GLOB)).toEqual([]);
    expect(bind("glob", [...GLOB, { key: "harper/glob-parent", version: "5.1.2" }])).toEqual([
      differs("glob", 'key "harper/glob-parent": expected glob@5.1.2, observed glob-parent@5.1.2, wrong resolved package'),
    ]);
    expect(bind("@fastify/static", [...FASTIFY, { key: "harper/@fastify/static/fastify-plugin", version: "6.0.0" }])).toEqual([
      differs("@fastify/static", 'key "harper/@fastify/static/fastify-plugin": expected @fastify/static@6.0.0, observed fastify-plugin@6.0.0, wrong resolved package'),
    ]);
    expect(bind("minimatch", [...MINIMATCH, { key: "glob", version: "13.0.6" }])).toEqual([
      differs("minimatch", 'key "glob": expected minimatch@13.0.6, observed glob@13.0.6, wrong resolved package'),
    ]);
  });

  it("B04 refuses a statement naming a workspace row as a wrong resolved package", () => {
    for (const version of ["workspace:packages/flair-bench", "0.63.1"]) {
      expect(bind("tar", [...TAR, { key: "@tpsdev-ai/flair-bench", version }])).toEqual([
        differs("tar", `key "@tpsdev-ai/flair-bench": expected tar@${version}, observed workspace @tpsdev-ai/flair-bench (workspace:packages/flair-bench), wrong resolved package`),
      ]);
    }
  });

  it("B04 compares keys and versions byte for byte: no trimming, case folding, Unicode or slash normalization", () => {
    const keyed = (key: string) => bind("minimatch", [...MINIMATCH.filter((c) => c.key !== "glob/minimatch"), { key, version: "10.2.5" }]);
    for (const key of [" glob/minimatch", "glob/minimatch ", "Glob/minimatch", "glob/ｍinimatch", "glob//minimatch", "glob\\minimatch", "glob/minimatch/"]) {
      expect(keyed(key)).toEqual([
        differs("minimatch", `key ${JSON.stringify(key)}: expected 10.2.5, observed no bun.lock row`),
        unstated("minimatch", "glob/minimatch", "10.2.5"),
      ]);
    }
    const spaced = [{ key: " tar ", version: "8.0.2" }, ...TAR.slice(1)];
    expect(bind("tar", spaced)).toEqual([
      differs("tar", 'key " tar ": expected 8.0.2, observed no bun.lock row'),
      unstated("tar", "tar", "8.0.2"),
    ]);
    for (const version of ["08.0.2", "8.0.2+build"]) {
      expect(bind("tar", [{ key: "tar", version }, ...TAR.slice(1)])).toEqual([differs("tar", `key "tar": expected ${version}, observed 8.0.2`)]);
    }
  });

  describe("B04 a changed lock refuses the unchanged statement", () => {
    const changed = (find: string, replace: string) => bind("tar", TAR, "<99999.0.0", bunLockInventory(variant(OBSERVED_LOCK, find, replace)));
    it("B04 an added nested row", () => {
      expect(changed('    "openclaw/tar": [', '    "node-llama-cpp/tar": ["tar@7.5.22", "", {}, "sha512-AAAA"],\n\n    "openclaw/tar": [')).toEqual([
        unstated("tar", "node-llama-cpp/tar", "7.5.22"),
      ]);
    });
    it("B04 a deleted nested row", () => {
      const line = OBSERVED_LOCK.split("\n").find((l) => l.startsWith('    "openclaw/tar": '))!;
      expect(changed(`${line}\n`, "")).toEqual([differs("tar", 'key "openclaw/tar": expected 7.5.22, observed no bun.lock row')]);
    });
    it("B04 a relocated nested row", () => {
      expect(changed('    "cmake-js/tar": [', '    "node-llama-cpp/cmake-js/tar": [')).toEqual([
        differs("tar", 'key "cmake-js/tar": expected 7.5.22, observed no bun.lock row'),
        unstated("tar", "node-llama-cpp/cmake-js/tar", "7.5.22"),
      ]);
    });
    it("B04 a changed nested version", () => {
      expect(changed('"openclaw-supported/tar": ["tar@7.5.22"', '"openclaw-supported/tar": ["tar@7.5.23"')).toEqual([
        differs("tar", 'key "openclaw-supported/tar": expected 7.5.22, observed 7.5.23'),
      ]);
    });
    it("B04 a changed fixed root version", () => {
      expect(changed('"tar": ["tar@8.0.2"', '"tar": ["tar@8.0.3"')).toEqual([differs("tar", 'key "tar": expected 8.0.2, observed 8.0.3')]);
    });
  });

  it("B04 refuses a package with no rows", () => {
    expect(bind("pkg-z", [{ key: "pkg-z", version: "1.0.0" }])).toEqual([
      differs("pkg-z", "bun.lock rows: expected at least one pkg-z row, observed none"),
      differs("pkg-z", 'key "pkg-z": expected 1.0.0, observed no bun.lock row'),
    ]);
  });

  it("B04 refuses an entry with no statement", () => {
    expect(bind("tar", undefined)).toEqual([differs("tar", "bunCopies: expected a non-empty array of {key, version}, observed nothing")]);
    expect(bind("tar", [{ key: "tar" }])).toEqual([differs("tar", "bunCopies: expected a non-empty array of {key, version}, observed an array")]);
  });

  it("B04 range: one copy in range binds when the statement is complete", () => {
    expect(bind("tar", TAR, ">=8.0.0 <8.0.3")).toEqual([]);
    expect(bind("tar", TAR.filter((c) => c.key !== "cmake-js/tar"), ">=8.0.0 <8.0.3")).toEqual([unstated("tar", "cmake-js/tar", "7.5.22")]);
  });

  it("B04 range: every copy outside the range is refused", () => {
    expect(bind("tar", TAR, ">=9.0.0")).toEqual([
      differs("tar", 'vulnerable range: expected a stated version inside ">=9.0.0", observed 8.0.2, 7.5.22, 7.5.22, 7.5.22'),
    ]);
    // Prerelease identifiers compare by SemVer precedence: beta.10 is above beta.2.
    const beta = bunLockInventory(variant(SKELETON, '"tar": ["tar@8.0.2"', '"tar": ["tar@1.0.0-beta.10"'));
    const copies = [{ key: "tar", version: "1.0.0-beta.10" }];
    expect(bind("tar", copies, "<1.0.0-beta.11", beta)).toEqual([]);
    expect(bind("tar", copies, "<1.0.0-beta.2", beta)).toEqual([
      differs("tar", 'vulnerable range: expected a stated version inside "<1.0.0-beta.2", observed 1.0.0-beta.10'),
    ]);
    // Majors above 2^53 compare without precision loss.
    const huge = bunLockInventory(variant(SKELETON, '"tar": ["tar@8.0.2"', '"tar": ["tar@9007199254740993.0.0"'));
    const hugeCopies = [{ key: "tar", version: "9007199254740993.0.0" }];
    expect(bind("tar", hugeCopies, "<=9007199254740993.0.0", huge)).toEqual([]);
    expect(bind("tar", hugeCopies, "<=9007199254740992.0.0", huge)).toEqual([
      differs("tar", 'vulnerable range: expected a stated version inside "<=9007199254740992.0.0", observed 9007199254740993.0.0'),
    ]);
  });

  it("B04 range: an empty range is refused", () => {
    for (const range of ["", "   "]) {
      expect(bind("tar", TAR, range)).toEqual([differs("tar", `vulnerable range: expected a comparator set, observed ${JSON.stringify(range)}`)]);
    }
  });

  it("B04 range: a range outside the supported comparator syntax is refused", () => {
    for (const range of ["^8.0.0", "8.x", ">= 8.0.0", "<8.0.0 || >=9.0.0", "*", "<v8.0.0"]) {
      expect(bind("tar", TAR, range)).toEqual([differs("tar", `vulnerable range: expected space-separated comparators, observed ${JSON.stringify(range)}`)]);
    }
  });
});

// ─── B05 binding_routes_and_diagnostics ──────────────────────────────────────

const VALIDATE_GHSA = "GHSA-rv73-9c8w-jp4c";
const VALIDATE_NODE = "node_modules/harper/node_modules/validate.js";
const committed = (ghsa: string, source: string) => {
  const found = ALLOWLIST.entries.find((e: any) => e.ghsa === ghsa && e.sources?.length === 1 && e.sources[0] === source);
  if (!found) throw new Error(`no committed ${source} entry for ${ghsa}`);
  return found;
};
const validateBun = (range = "<=0.13.1", severity = "moderate", ghsa = VALIDATE_GHSA, name = "validate.js") => ({
  [name]: [{ id: 1, url: `https://github.com/advisories/${ghsa}`, title: ghsa, severity, vulnerable_versions: range }],
});
const VALIDATE_NPM = {
  vulnerabilities: {
    "validate.js": { nodes: [VALIDATE_NODE], via: [{ url: `https://github.com/advisories/${VALIDATE_GHSA}`, title: VALIDATE_GHSA, severity: "moderate", range: "<=0.13.1" }] },
  },
};

interface Route {
  name: string;
  entries: () => object[];
  npm: Record<string, object>;
  /** How many advisories the run admits when the bun binding is refused. */
  allowlistedWhenRefused: number;
}
/** The two routes a bun advisory reaches admit() on: one entry for its GHSA, or a bun entry beside a live npm-install sibling. */
const ROUTES: Route[] = [
  { name: "single", entries: () => [committed(VALIDATE_GHSA, "bun")], npm: {}, allowlistedWhenRefused: 0 },
  { name: "sibling", entries: () => [committed(VALIDATE_GHSA, "bun"), committed(VALIDATE_GHSA, "npm-install")], npm: { "npm-install": VALIDATE_NPM }, allowlistedWhenRefused: 1 },
];

function runRoute(route: Route, over: Partial<GateOptions> = {}) {
  return runGate({
    entries: route.entries(),
    bun: validateBun(),
    npm: route.npm,
    deps: { "npm-install": { harper: "5.3.6" } },
    trees: { "npm-install": [["node_modules/harper", pkg("harper", "5.3.6", ["validate.js"])], [VALIDATE_NODE, pkg("validate.js", "0.13.1")]] },
    today: TODAY,
    historyDate: HISTORY,
    ...over,
  });
}

const VALIDATE_ROW = '"harper/validate.js": ["validate.js@0.13.1"';
const bindingLine = (detail: string) => `bun binding refused for ${VALIDATE_GHSA} (validate.js): ${detail}. ${REMEDY}`;

/** The route with bun.lock's validate.js at `version`, stated as such, and Bun reporting `range`. */
function runStatedCopy(route: Route, version: string, range: string) {
  return runRoute(route, {
    entries: route.entries().map((entry: any) => (entry.sources[0] === "bun" ? { ...entry, bunCopies: [{ key: "validate.js", version }] } : entry)),
    lock: variant(REPO_BUN_LOCK, VALIDATE_ROW, `"validate.js": ["validate.js@${version}"`),
    bun: validateBun(range),
  });
}

describe.each(ROUTES)("B05 binding_routes_and_diagnostics — $name route", (route) => {
  /** A refused bun binding: exit 1, the diagnostic, the bun advisory blocked and not admitted. */
  function expectRefused(res: ReturnType<typeof runGate>, ...lines: string[]) {
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(1);
    for (const line of lines) expect(res.stdout).toContain(`    - ${line}\n`);
    expect(res.stdout).toContain(`  allowlisted (justified + dated):  ${route.allowlistedWhenRefused}\n`);
    expect(res.stdout).toContain("  blocking:                         1\n");
    expect(res.stdout).not.toContain(PASS);
  }

  it(`B05 control (${route.name}): the committed statement and the one-in-range copy pass`, () => {
    for (const res of [
      runRoute(route),
      runStatedCopy(route, "1.0.0-beta.10", "<1.0.0-beta.11"),
      runStatedCopy(route, "9007199254740993.0.0", "<=9007199254740993.0.0"),
    ]) {
      console.log(`[B05/${route.name}] control`, res.status, summary(res));
      expect(res.status).toBe(0);
      expect(res.stdout).toContain(`  allowlisted (justified + dated):  ${route.allowlistedWhenRefused + 1}\n`);
      expect(res.stdout).toContain(PASS);
    }
  }, CASE_MS);

  it(`B05 refuses a changed version (${route.name})`, () => {
    const res = runRoute(route, { lock: variant(REPO_BUN_LOCK, VALIDATE_ROW, '"harper/validate.js": ["validate.js@0.13.0"') });
    expectRefused(res, bindingLine('key "harper/validate.js": expected 0.13.1, observed 0.13.0'));
  }, CASE_MS);

  it(`B05 refuses an extra row (${route.name})`, () => {
    const res = runRoute(route, { lock: variant(REPO_BUN_LOCK, `    ${VALIDATE_ROW}`, `    "validate.js": ["validate.js@0.12.0", "", {}, "sha512-AAAA"],\n\n    ${VALIDATE_ROW}`) });
    expectRefused(res, bindingLine('key "validate.js": expected no row (not stated), observed 0.12.0'));
  }, CASE_MS);

  it(`B05 refuses a range every copy is outside (${route.name})`, () => {
    const res = runRoute(route, { bun: validateBun("<0.13.0") });
    expectRefused(res, bindingLine('vulnerable range: expected a stated version inside "<0.13.0", observed 0.13.1'));
    expectRefused(runStatedCopy(route, "1.0.0-beta.10", "<1.0.0-beta.2"), bindingLine('vulnerable range: expected a stated version inside "<1.0.0-beta.2", observed 1.0.0-beta.10'));
    expectRefused(
      runStatedCopy(route, "9007199254740993.0.0", "<=9007199254740992.0.0"),
      bindingLine('vulnerable range: expected a stated version inside "<=9007199254740992.0.0", observed 9007199254740993.0.0'),
    );
  }, CASE_MS);

  it(`B05 refuses an empty range (${route.name})`, () => {
    const res = runRoute(route, { bun: validateBun("") });
    expectRefused(res, bindingLine('vulnerable range: expected a comparator set, observed ""'));
  }, CASE_MS);

  it(`B05 refuses an unparseable range (${route.name})`, () => {
    const res = runRoute(route, { bun: validateBun("^0.13.0") });
    expectRefused(res, bindingLine('vulnerable range: expected space-separated comparators, observed "^0.13.0"'));
  }, CASE_MS);

  it(`B05 a throw in the binding check fails the run (${route.name})`, () => {
    const res = runRoute(route, {
      after: (root) => {
        const path = join(root, "scripts/audit-gate.mjs");
        const head = "export function bunBindingProblems(adv, entry, inventory) {";
        writeFileSync(path, variant(readFileSync(path, "utf8"), head, `${head}\n  throw new Error("injected binding fault");`));
      },
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("audit-gate crashed: Error: injected binding fault");
    expect(res.stdout).not.toContain(PASS);
    expect(res.stdout).not.toContain("allowlisted (justified + dated)");
  }, CASE_MS);
});

// ─── B09 existing_policy_survives_binding ────────────────────────────────────

describe("B09 existing_policy_survives_binding", () => {
  const sibling = ROUTES[1]!;
  const single = ROUTES[0]!;
  /** A refusal that is not the binding's: exit 1, the named line, and no bun binding refusal. */
  function expectPolicyRefusal(res: ReturnType<typeof runGate>, line: string) {
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(1);
    expect(res.stdout).toContain(line);
    expect(res.stdout).not.toContain("bun binding refused");
    expect(res.stdout).not.toContain(PASS);
  }

  it("B09 refuses a GHSA no entry names", () => {
    const res = runRoute(sibling, { bun: { ...validateBun(), "validate.js": [...validateBun()["validate.js"]!, ...validateBun("<=0.13.1", "moderate", "GHSA-zzzz-zzzz-zz01")["validate.js"]!] } });
    expectPolicyRefusal(res, "MODERATE GHSA-zzzz-zzzz-zz01 in validate.js (<=0.13.1) is NOT allowlisted.");
  }, CASE_MS);

  it("B09 refuses an advisory against another package", () => {
    const res = runRoute(single, { bun: validateBun("<=0.13.1", "moderate", VALIDATE_GHSA, "validatejs") });
    expectPolicyRefusal(res, `allowlist entry ${VALIDATE_GHSA} says package "validate.js" but the advisory is against "validatejs". Correct the entry.`);
  }, CASE_MS);

  it("B09 refuses the advisory in a source no entry names", () => {
    const res = runRoute(sibling, { npm: { "npm-install": VALIDATE_NPM, "npm-install-n8n": VALIDATE_NPM } });
    expectPolicyRefusal(res, `MODERATE ${VALIDATE_GHSA} in validate.js (<=0.13.1) is NOT allowlisted in source [npm-install-n8n]`);
  }, CASE_MS);

  it("B09 refuses a changed severity", () => {
    const res = runRoute(sibling, { bun: validateBun("<=0.13.1", "high") });
    expectPolicyRefusal(res, `allowlist entry[0] (${VALIDATE_GHSA} / validate.js, sources [bun], via harper -> validate.js) records severity "moderate" but the advisory is now "high"`);
  }, CASE_MS);

  it("B09 refuses an expired entry", () => {
    const res = runRoute(sibling, { entries: [{ ...committed(VALIDATE_GHSA, "bun"), expires: TODAY }, committed(VALIDATE_GHSA, "npm-install")] });
    expectPolicyRefusal(res, `allowlist entry[0] (${VALIDATE_GHSA} / validate.js, sources [bun], via harper -> validate.js) (moderate) EXPIRED on ${TODAY}.`);
  }, CASE_MS);

  it("B09 refuses an entry added after its first history day", () => {
    const res = runRoute(sibling, {
      entries: [{ ...committed(VALIDATE_GHSA, "bun"), added: TODAY }, committed(VALIDATE_GHSA, "npm-install")],
      historyDate: "2026-12-04T12:00:00Z",
    });
    expectPolicyRefusal(res, `lifetime cap: "added" (${TODAY}) is later than the advisory's first history day (2026-12-04).`);
  }, CASE_MS);

  it("B09 refuses two bun entries for one advisory and package", () => {
    const res = runRoute(sibling, {
      entries: [committed(VALIDATE_GHSA, "bun"), { ...committed(VALIDATE_GHSA, "bun"), introducedBy: "harper -> other -> validate.js" }, committed(VALIDATE_GHSA, "npm-install")],
    });
    expectPolicyRefusal(res, `both cover ${VALIDATE_GHSA} (validate.js) in source "bun"`);
  }, CASE_MS);

  it("B09 refuses a stale bun entry beside a live npm sibling", () => {
    const res = runRoute(sibling, { bun: {} });
    expectPolicyRefusal(res, `allowlist entry[0] (${VALIDATE_GHSA} / validate.js, sources [bun], via harper -> validate.js) is STALE`);
  }, CASE_MS);

  it("B09 the tar bench sibling: the bun entry binds and a stale bun entry is refused", () => {
    const TAR_GHSA = "GHSA-25mm-r35j-6hgm";
    const bench = { vulnerabilities: { tar: { nodes: ["node_modules/tar"], via: [{ url: `https://github.com/advisories/${TAR_GHSA}`, title: TAR_GHSA, severity: "high", range: ">=7.5.22 <8.0.0" }] } } };
    const opts = (bun: Record<string, object[]>) => ({
      entries: [committed(TAR_GHSA, "bun"), committed(TAR_GHSA, "npm-install-bench")],
      bun,
      npm: { "npm-install-bench": bench },
      deps: { "npm-install-bench": { "node-llama-cpp": "*" } },
      trees: {
        "npm-install-bench": [
          ["node_modules/node-llama-cpp", pkg("node-llama-cpp", "3.22.3", ["cmake-js"])],
          ["node_modules/cmake-js", pkg("cmake-js", "8.0.0", ["tar"])],
          ["node_modules/tar", pkg("tar", "7.5.24")],
        ] as [string, Record<string, unknown>][],
      },
      today: TODAY,
      historyDate: HISTORY,
    });
    const tarBun = { tar: [{ id: 1, url: `https://github.com/advisories/${TAR_GHSA}`, title: TAR_GHSA, severity: "high", vulnerable_versions: ">=7.5.22 <8.0.0" }] };
    const ok = runGate(opts(tarBun));
    console.log("[B09] tar bench control", ok.status, summary(ok));
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain(PASS);
    expectPolicyRefusal(runGate(opts({})), `allowlist entry[0] (${TAR_GHSA} / tar, sources [bun], via @tpsdev-ai/openclaw-flair -> openclaw -> tar; @tpsdev-ai/flair-bench -> node-llama-cpp -> cmake-js -> tar) is STALE`);
  }, CASE_MS * 2);
});
