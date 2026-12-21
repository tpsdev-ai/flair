import { shellScript } from "../helpers/shell-script.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  REQUIRED_UNIT_FILES, ROOT, SHARD_PINS, SHARDS, assignShards, coverageReport, listUnitFiles, pinProblems, requiredFileProblems, shardFiles, verifyShards,
} from "../../scripts/ci/unit-shards.mjs";
import { unitPlan } from "../../scripts/test-unit.ts";
import { LANE_SHARDS, assignLaneShards } from "../../scripts/ci/lane-shards.mjs";
import { testFilesUnder } from "../../scripts/ci/check-cli-spawn-budgets.mjs";
import { checkCoverageGate, gateCases, parseWorkflows, respacedGate, type Gate } from "../helpers/workflow-gate";

const ALL = listUnitFiles();
const fixtures: string[] = [];
afterEach(() => { for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const SUFFIXES = [".test", "_test", ".spec", "_spec"];
const EXTENSIONS = ["js", "jsx", "ts", "tsx", "mjs", "cjs", "mts", "cts"];
const DIRS = ["test", "test/unit", "test/unit/nested"];
const FIXTURE_FILES = DIRS.flatMap(dir => SUFFIXES.flatMap(suffix =>
  EXTENSIONS.map(extension => `${dir}/sample${suffix}.${extension}`)));

function fixtureRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "flair-shard-fixture-")));
  fixtures.push(root);
  mkdirSync(join(root, "scripts/ci"), { recursive: true });
  mkdirSync(join(root, "test/unit/nested"), { recursive: true });
  for (const file of [...FIXTURE_FILES, ...REQUIRED_UNIT_FILES, ...Object.keys(SHARD_PINS)]) writeFileSync(join(root, file), "");
  writeFileSync(join(root, "test/unit/not-a-test.ts"), "");
  cpSync(join(ROOT, "scripts/ci/test-files.mjs"), join(root, "scripts/ci/test-files.mjs"));
  cpSync(join(ROOT, "scripts/ci/unit-shards.mjs"), join(root, "scripts/ci/unit-shards.mjs"));
  return root;
}

// An independent enumeration (shell find) filtered by Bun's documented test
// filename patterns, checked against the module's own discovery (flair#2288).
const BUN_TEST_NAME = /(?:\.test|_test|\.spec|_spec)\.(?:[cm]?[jt]s|[jt]sx)$/i;

function findFiles(): string[] {
  const r = spawnSync("bash", [shellScript("{ find test/unit -type f; find test -maxdepth 1 -type f; } | LC_ALL=C sort")], {
    cwd: ROOT, encoding: "utf8", timeout: 15_000,
  });
  if (r.status !== 0) throw new Error(`find failed: ${r.stderr}`);
  return r.stdout.split("\n").filter(file => BUN_TEST_NAME.test(file)).sort();
}

describe("unit-shards — discovery", () => {
  test("matches independent discovery", () => {
    expect(ALL).toEqual(findFiles());
    expect(ALL.length).toBeGreaterThan(0);
  });

  test("includes every runner suffix and extension at both root boundaries", () => {
    const root = fixtureRoot();
    const expected = [...FIXTURE_FILES, ...REQUIRED_UNIT_FILES, ...Object.keys(SHARD_PINS)].sort();
    expect(listUnitFiles(root)).toEqual(expected);
    expect(testFilesUnder(root).map(file => relative(root, file))).toEqual(expected);
    const result = spawnSync("node", [join(root, "scripts/ci/unit-shards.mjs"), "--verify", "--of", "1"], {
      encoding: "utf8", timeout: 20_000,
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`${expected.length}/${expected.length} files covered`);
  });

  for (const dir of ["test", "test/unit"]) {
    for (const defect of ["missing", "empty"]) {
      test(`${defect} ${dir} fails discovery and the coverage gate`, () => {
        const root = fixtureRoot();
        if (dir === "test/unit") {
          rmSync(join(root, dir), { recursive: true });
          if (defect === "empty") mkdirSync(join(root, dir));
        } else if (defect === "missing") {
          rmSync(join(root, dir), { recursive: true });
        } else {
          for (const file of FIXTURE_FILES.filter(file => file.startsWith(`${dir}/sample`))) {
            rmSync(join(root, file));
          }
        }
        expect(() => listUnitFiles(root)).toThrow();
        const result = spawnSync("node", [join(root, "scripts/ci/unit-shards.mjs"), "--verify"], {
          cwd: root, encoding: "utf8", timeout: 20_000,
        });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(dir);
        expect(result.stdout).not.toContain("files covered");
      });
    }
  }

  test("matches the file arguments passed to Bun by the shared lane's shard steps", () => {
    const steps = unitPlan(ROOT).filter(step => step.shard !== undefined);
    for (const step of steps) expect(step.args).toEqual(["test", ...step.files]);
    const laneFiles = steps.flatMap(step => step.args.slice(1).map(file => relative(ROOT, file))).sort();
    expect(laneFiles).toEqual(ALL);
  });

  test("real Bun executes only the shard's assigned fixture files", () => {
    const root = fixtureRoot();
    rmSync(join(root, "test"), { recursive: true });
    for (const file of ["test/selected.test.ts", "test/unit/selected.test.ts", "packages/flair-client/test/unit/selected.test.ts"]) {
      mkdirSync(join(root, file, ".."), { recursive: true });
      writeFileSync(join(root, file), `import { test } from "bun:test"; test(${JSON.stringify(`FILE:${file}`)}, () => { console.log(${JSON.stringify(`EXECUTED:${file}`)}); });`);
    }
    const requiredDirs = ["test/unit-isolated", ...unitPlan(ROOT).filter(step => step.cwd !== ROOT).map(step => relative(ROOT, join(step.cwd, "test"))), "packages/adk-flair-js/test/unit"];
    for (const dir of requiredDirs) {
      mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, dir, "placeholder.test.ts"), "");
    }
    const steps = unitPlan(root).filter(step => step.shard !== undefined && step.files.length);
    for (const dir of new Set(requiredDirs)) rmSync(join(root, dir, "placeholder.test.ts"));
    for (const step of steps) {
      const result = spawnSync(process.execPath, step.args, { cwd: root, encoding: "utf8", timeout: 20_000 });
      expect(result.status).toBe(0);
      const executed = result.stdout.split("\n").filter(line => line.startsWith("EXECUTED:")).map(line => line.slice("EXECUTED:".length)).sort();
      expect(executed).toEqual(step.files.map(file => relative(root, file)).sort());
      expect(result.stderr).toContain(`${step.files.length} pass`);
      expect(result.stderr).toContain("0 fail");
    }
  }, 30_000);
});

describe("unit-shards — assignment", () => {
  for (const of of [1, 2, 3, 4, 7]) {
    test(`${of} shards partition the discovered files`, () => {
      expect(verifyShards(of, ALL)).toEqual({
        total: ALL.length, covered: ALL.length, missing: [], duplicated: [], unknown: [], empty: [],
        requiredTotal: REQUIRED_UNIT_FILES.length, required: [], pins: [],
      });
    });
  }

  test("adding a file leaves all existing assignments unchanged", () => {
    const before = assignShards(ALL, SHARDS);
    const added = "test/unit/aaa-added-file.test.jsx";
    const after = assignShards([...ALL, added], SHARDS);
    for (const [index, shard] of before.entries()) {
      expect(after[index].filter(file => file !== added)).toEqual(shard);
    }
    expect(after.flat().filter(file => file === added)).toHaveLength(1);
    expect(assignShards([...ALL].reverse(), SHARDS)).toEqual(before);
  });

  test("reports omissions and duplicates", () => {
    const shards = assignShards(ALL, SHARDS);
    const dropped = shards[0][0];
    expect(coverageReport(ALL, shards.map((shard, i) => i === 0 ? shard.slice(1) : shard)).missing).toEqual([dropped]);
    expect(coverageReport(ALL, [...shards, [ALL[0]]]).duplicated).toEqual([ALL[0]]);
  });
});

describe("unit-shards — slow-file pins", () => {
  const DEPLOY = "test/unit/deploy-discovery-2283.test.ts";
  const WAIT = "test/unit/wait-for-harper.test.ts";
  const hashShard = (file: string, of: number): number =>
    (createHash("sha256").update(file).digest().readUInt32BE(0) % of) + 1;
  const shardsHolding = (shards: string[][], file: string): number[] =>
    shards.flatMap((shard, at) => (shard.includes(file) ? [at + 1] : []));

  test("each slow file is pinned once at the default root count", () => {
    const shards = assignShards(ALL, SHARDS);
    expect(SHARDS).toBe(6);
    expect(shardsHolding(shards, DEPLOY)).toEqual([2]);
    expect(shardsHolding(shards, WAIT)).toEqual([6]);
  });

  test("the composed lane plan puts the two slow files in different lane shards", () => {
    const lanes = assignLaneShards(unitPlan(ROOT), LANE_SHARDS).map(
      steps => steps.flatMap(step => step.files),
    );
    const deploy = lanes.flatMap((files, at) => (files.includes(join(ROOT, DEPLOY)) ? [at + 1] : []));
    const wait = lanes.flatMap((files, at) => (files.includes(join(ROOT, WAIT)) ? [at + 1] : []));
    expect(deploy).toHaveLength(1);
    expect(wait).toHaveLength(1);
    expect(deploy).not.toEqual(wait);
  });

  test("an alternate root count keeps the hash assignment", () => {
    const of = 7;
    const shards = assignShards(ALL, of);
    expect(shardsHolding(shards, DEPLOY)).toEqual([hashShard(DEPLOY, of)]);
    expect(shardsHolding(shards, WAIT)).toEqual([hashShard(WAIT, of)]);
  });
});

describe("unit-shards — required files", () => {
  test("the six required files exist, are discovered and are each selected by exactly one shard", () => {
    expect(REQUIRED_UNIT_FILES).toHaveLength(6);
    expect(new Set(REQUIRED_UNIT_FILES).size).toBe(6);
    const shards = assignShards(ALL, SHARDS);
    for (const file of REQUIRED_UNIT_FILES) {
      expect(ALL).toContain(file);
      expect(shards.filter(shard => shard.includes(file))).toHaveLength(1);
    }
    expect(verifyShards(SHARDS).required).toEqual([]);
  });

  test("a required file selected twice or never is named by path", () => {
    const [file] = REQUIRED_UNIT_FILES;
    const shards = assignShards(ALL, SHARDS);
    expect(requiredFileProblems([file], ALL, [...shards, [file]])).toEqual([`${file} is selected 2 times`]);
    expect(requiredFileProblems([file], ALL, shards.map(shard => shard.filter(other => other !== file))))
      .toEqual([`${file} is selected 0 times`]);
  });

  test("--verify fails by path when discovery drops a required file that still exists", () => {
    const root = fixtureRoot();
    const modulePath = join(root, "scripts/ci/unit-shards.mjs");
    const file = "test/unit/required-refusals.test.ts";
    const source = readFileSync(modulePath, "utf8");
    expect(source.split("return found.sort();")).toHaveLength(2);
    writeFileSync(modulePath, source.replace("return found.sort();", `return found.filter(found => found !== ${JSON.stringify(file)}).sort();`));
    const result = spawnSync("node", [modulePath, "--verify"], { cwd: root, encoding: "utf8", timeout: 20_000 });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("0 missing, 0 duplicated");
    expect(result.stderr).toContain(`required: ${file} is not discovered`);
    expect(result.stderr).toContain(`required: ${file} is selected 0 times`);
    expect(result.stderr).not.toContain("does not exist");
  });

  test("--verify fails by path when a required file does not exist", () => {
    const root = fixtureRoot();
    const file = "test/unit/production-auth.test.ts";
    rmSync(join(root, file));
    const result = spawnSync("node", [join(root, "scripts/ci/unit-shards.mjs"), "--verify"], { cwd: root, encoding: "utf8", timeout: 20_000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`required: ${file} does not exist`);
    expect(result.stderr).toContain(`required: ${file} is not discovered`);
  });

  test("an ordinary new file is still discovered and assigned next to the required files", () => {
    const root = fixtureRoot();
    const added = "test/unit/nested/ordinary-added.test.ts";
    writeFileSync(join(root, added), "");
    const files = listUnitFiles(root);
    expect(files).toContain(added);
    expect(assignShards(files, SHARDS).filter(shard => shard.includes(added))).toHaveLength(1);
    const result = spawnSync("node", [join(root, "scripts/ci/unit-shards.mjs"), "--verify"], { cwd: root, encoding: "utf8", timeout: 20_000 });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`${files.length}/${files.length} files covered, 0 missing, 0 duplicated, 6 required files checked, 0 required problems`);
  });
});

describe("unit-shards — shard pins", () => {
  test("a pin for a file discovery does not find is named", () => {
    const pins = { "test/unit/pin-target-missing.test.ts": 2 };
    const problems: string[] = pinProblems(pins, ALL, SHARDS);
    expect(problems).toEqual(["test/unit/pin-target-missing.test.ts is not discovered"]);
    const report = verifyShards(SHARDS, ALL, REQUIRED_UNIT_FILES, ROOT, pins);
    expect(report.pins).toEqual(problems);
  });

  test("--verify reports both undiscovered pins at the default count and ignores them at five", () => {
    const root = fixtureRoot();
    const files = Object.keys(SHARD_PINS);
    expect(files).toHaveLength(2);
    for (const file of files) rmSync(join(root, file));
    const total = FIXTURE_FILES.length + REQUIRED_UNIT_FILES.length;
    const diagnostics = files.map(file => `pin: ${file} is not discovered\n`).join("");
    for (const [count, args, status, problems, stderr] of [
      [SHARDS, [], 1, 2, diagnostics],
      [5, ["--of", "5"], 0, 0, ""],
    ] as const) {
      const result = spawnSync("node", [join(root, "scripts/ci/unit-shards.mjs"), "--verify", ...args], {
        cwd: root, encoding: "utf8", timeout: 20_000,
      });
      expect(result.status).toBe(status);
      expect(result.stdout).toBe(
        `shards of ${count}: ${total}/${total} files covered, 0 missing, 0 duplicated, ` +
        `${REQUIRED_UNIT_FILES.length} required files checked, 0 required problems, ${problems} pin problems\n`,
      );
      expect(result.stderr).toBe(stderr);
    }
  });

  test("the real pins name discovered files", () => {
    expect(Object.keys(SHARD_PINS).length).toBeGreaterThan(0);
    expect(verifyShards(SHARDS).pins).toEqual([]);
  });
});

describe("unit-shards — CLI", () => {
  const run = (...args: string[]) => spawnSync("node", ["scripts/ci/unit-shards.mjs", ...args], {
    cwd: ROOT, encoding: "utf8", timeout: 20_000,
  });

  for (const defect of ["missing", "duplicated"] as const) {
    test(`--verify exits 1 and names a ${defect} file`, () => {
      const root = fixtureRoot();
      const modulePath = join(root, "scripts/ci/unit-shards.mjs");
      const name = "test/unit/sample.test.jsx";
      const source = readFileSync(modulePath, "utf8");
      const injected = defect === "missing"
        ? `for (const bucket of buckets) { const at = bucket.indexOf(${JSON.stringify(name)}); if (at !== -1) bucket.splice(at, 1); }`
        : `buckets[0].push(${JSON.stringify(name)});`;
      expect(source).toContain("return buckets.map");
      writeFileSync(modulePath, source.replace("return buckets.map", `${injected}\n  return buckets.map`));
      const result = spawnSync("node", [modulePath, "--verify"], { cwd: root, encoding: "utf8", timeout: 20_000 });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`${defect}: ${name}`);
    });
  }

  test("--verify rejects empty shards in a valid small corpus", () => {
    const root = fixtureRoot();
    rmSync(join(root, "test"), { recursive: true });
    mkdirSync(join(root, "test/unit"), { recursive: true });
    writeFileSync(join(root, "test/root.test.ts"), "");
    writeFileSync(join(root, "test/unit/child.test.ts"), "");
    const files = listUnitFiles(root);
    const empty = assignShards(files, SHARDS).flatMap((files, index) => files.length ? [] : [index + 1]);
    expect(empty.length).toBeGreaterThan(0);
    expect(verifyShards(SHARDS, files).empty).toEqual(empty);
    const result = spawnSync("node", [join(root, "scripts/ci/unit-shards.mjs"), "--verify"], { cwd: root, encoding: "utf8", timeout: 20_000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`empty shards: ${empty.join(", ")}`);
  });

  test("--list-all prints the sorted corpus", () => {
    const r = run("--list-all");
    expect(r.status).toBe(0);
    expect(r.stdout.split("\n").filter(Boolean)).toEqual(ALL);
  });

  test("--shard defaults to the lane's shard count", () => {
    const r = run("--shard", "2");
    expect(r.status).toBe(0);
    expect(r.stdout.split("\n").filter(Boolean)).toEqual(shardFiles(2, SHARDS, ALL));
  });

  test("--shard accepts another shard count", () => {
    const r = run("--shard", "2", "--of", "3");
    expect(r.status).toBe(0);
    expect(r.stdout.split("\n").filter(Boolean)).toEqual(shardFiles(2, 3, ALL));
  });

  test("--verify passes on the current assignment", () => {
    const r = run("--verify");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`${ALL.length}/${ALL.length} files covered, 0 missing, 0 duplicated`);
  });

  for (const { args, status } of [
    { args: ["--shard", "0"], status: 1 },
    { args: ["--shard", "5", "--of", "4"], status: 1 },
    { args: ["--verify", "--of", "0"], status: 2 },
    { args: ["--list-all", "--of", "2"], status: 2 },
    { args: ["--verify", "--other"], status: 2 },
    { args: [], status: 2 },
  ]) {
    test(`invalid arguments fail: ${args.join(" ")}`, () => {
      expect(run(...args).status).toBe(status);
      expect(run("--nope").status).toBe(2);
    });
  }

});

const WORKFLOW_DIR = join(ROOT, ".github", "workflows");
const UNIT_GATE: Gate = {
  step: "Verify root unit shard coverage",
  command: "node scripts/ci/unit-shards.mjs --verify",
};

describe("root-unit shard coverage gate workflow shape", () => {
  test("the committed workflows satisfy the checker", () => {
    expect(() => checkCoverageGate(parseWorkflows(WORKFLOW_DIR), UNIT_GATE)).not.toThrow();
  });

  test("the canonical command accepts normalised whitespace", () => {
    expect(() => checkCoverageGate(respacedGate(WORKFLOW_DIR, UNIT_GATE), UNIT_GATE)).not.toThrow();
  });

  for (const [label, build, error] of gateCases(WORKFLOW_DIR, UNIT_GATE)) {
    test(`refuses ${label}`, () => {
      const mutated = build();
      expect(() => checkCoverageGate(mutated, UNIT_GATE)).toThrow(error);
    });
  }
});
