import { shellScript } from "../helpers/shell-script.ts";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import { tempDir } from "../helpers/temp-dir.ts";

/**
 * The environment the fixture's git commands run under, with git's automatic
 * background maintenance turned OFF (flair#2426).
 *
 * `git fetch` finishes by spawning `git maintenance run --auto`, which detaches
 * on a git that honours `gc.autoDetach` (the default) and keeps writing into the
 * repository after `git fetch` returns. These repositories live under a
 * `tempDir()` that `bun test` sweeps as soon as the test ends, so a writer still
 * running mid-sweep leaves the directory behind for the unit lane's temp-dir
 * leak guard. `maintenance.auto=false` keeps git from spawning that command;
 * `gc.auto=0` disables the gc task behind it.
 *
 * git also reads the legacy `GIT_CONFIG_PARAMETERS` carrier; an inherited
 * entry there can reappear after the indexed pairs and turn maintenance back
 * on (flair#2486), so the same two settings are appended to that carrier as
 * well.
 */
function noAutomaticMaintenance(inherited: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const raw = inherited.GIT_CONFIG_COUNT;
  if (raw !== undefined && raw !== "" && !/^\d+$/.test(raw)) {
    throw new Error(`GIT_CONFIG_COUNT is not a non-negative integer: ${JSON.stringify(raw)}`);
  }
  const n = raw ? Number(raw) : 0;
  const env: NodeJS.ProcessEnv = {
    ...inherited,
    GIT_CONFIG_COUNT: String(n + 2),
    [`GIT_CONFIG_KEY_${n}`]: "maintenance.auto",
    [`GIT_CONFIG_VALUE_${n}`]: "false",
    [`GIT_CONFIG_KEY_${n + 1}`]: "gc.auto",
    [`GIT_CONFIG_VALUE_${n + 1}`]: "0",
  };
  const legacy = inherited.GIT_CONFIG_PARAMETERS;
  if (legacy !== undefined && legacy !== "") {
    env.GIT_CONFIG_PARAMETERS = `${legacy} 'maintenance.auto=false' 'gc.auto=0'`;
  }
  return env;
}

interface Step {
  name?: string;
  id?: string;
  run?: string;
  uses?: string;
  if?: string;
  "continue-on-error"?: boolean;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}

const root = join(import.meta.dir, "..", "..");
const workflow = yaml.load(readFileSync(join(root, ".github/workflows/adk-flair-publish.yml"), "utf8")) as {
  on: { push: { tags: string[] }; workflow_dispatch: { inputs: { version: { required: boolean } } } };
  jobs: { resolve: { outputs: Record<string, string>; steps: Step[] }; publish: { needs: string; concurrency: { group: string; "cancel-in-progress": boolean }; environment: string; permissions: Record<string, string>; steps: Step[] } };
};
const job = workflow.jobs.publish;
const resolve = workflow.jobs.resolve.steps.find(step => step.id === "ver")!;
const verify = job.steps.find(step => step.name === "Verify wheel and sdist on PyPI")!;
const ancestry = job.steps.find(step => step.name === "Verify tagged commit is on main")!;
const guard = job.steps.find(step => step.name === "Verify pyproject.toml version matches the tag")!;

function runVersion(ref: string, projectVersion: string, input?: string) {
  const cwd = tempDir("flair-adk-publish-");
  mkdirSync(join(cwd, "packages/adk-flair"), { recursive: true });
  writeFileSync(join(cwd, "packages/adk-flair/pyproject.toml"), `[project]\nversion = "${projectVersion}"\n`);
  const output = join(cwd, "output");
  writeFileSync(output, "");
  const resolved = spawnSync("bash", ["-e", "-o", "pipefail", shellScript(resolve.run!)], {
    cwd, encoding: "utf8",
    env: { ...process.env, EVENT: input === undefined ? "push" : "workflow_dispatch", REF_NAME: ref, INPUT_VERSION: input ?? "", GITHUB_OUTPUT: output },
  });
  if (resolved.status !== 0) return { status: resolved.status, text: resolved.stdout + resolved.stderr, version: "" };
  const version = readFileSync(output, "utf8").trim().replace(/^version=/, "");
  const checked = spawnSync("bash", ["-e", "-o", "pipefail", shellScript(guard.run!)], {
    cwd, encoding: "utf8", env: { ...process.env, VERSION: version },
  });
  return { status: checked.status, text: resolved.stdout + resolved.stderr + checked.stdout + checked.stderr, version };
}

describe("adk-flair publishing", () => {
  test("both tag triggers and the manual fallback reach the protected job", () => {
    expect(workflow.on.push.tags).toEqual(["v*", "adk-flair-v*"]);
    expect(workflow.on.workflow_dispatch.inputs.version.required).toBe(true);
    expect(job.environment).toBe("adk-flair-publish");
    expect(job.permissions).toEqual({ "id-token": "write", contents: "read" });
    expect(resolve.env).toEqual({ EVENT: "${{ github.event_name }}", REF_NAME: "${{ github.ref_name }}", INPUT_VERSION: "${{ inputs.version }}" });
    expect(guard.env?.VERSION).toBe("${{ needs.resolve.outputs.version }}");
  });

  test("version and ancestry guards run before the pinned publisher", () => {
    const publishIndex = job.steps.findIndex(step => step.uses?.startsWith("pypa/gh-action-pypi-publish@"));
    expect(publishIndex).toBeGreaterThan(-1);
    expect(job.steps[publishIndex].uses).toMatch(/@[a-f0-9]{40}$/);
    expect(job.needs).toBe("resolve");
    expect(workflow.jobs.resolve.outputs.version).toBe("${{ steps.ver.outputs.version }}");
    expect(resolve.if).toBeUndefined();
    expect(resolve["continue-on-error"]).toBeUndefined();
    for (const step of [guard, ancestry]) {
      expect(step.run).toBeTruthy();
      expect(step.if).toBeUndefined();
      expect(step["continue-on-error"]).toBeUndefined();
      expect(job.steps.indexOf(step)).toBeLessThan(publishIndex);
    }
    expect(job.concurrency).toEqual({ group: "adk-flair-publish-${{ needs.resolve.outputs.version }}", "cancel-in-progress": false });
    expect(verify.env?.VERSION).toBe("${{ needs.resolve.outputs.version }}");
    expect(job.steps[publishIndex].uses).toBe("pypa/gh-action-pypi-publish@dc37677b2e1c63e2034f94d8a5b11f265b73ba33");
    expect(job.steps[publishIndex].with).toEqual({ "packages-dir": "packages/adk-flair/dist", "skip-existing": true });
    expect(job.steps.findIndex(step => step.name === "Build wheel and sdist")).toBeLessThan(publishIndex);
    expect(job.steps.indexOf(verify)).toBeGreaterThan(publishIndex);
    expect(job.steps.findIndex(step => step.name === "Summary")).toBeGreaterThan(job.steps.indexOf(verify));
    for (const step of job.steps) {
      expect(step.if).toBeUndefined();
      expect(step["continue-on-error"]).toBeUndefined();
    }
  });

  test("git maintenance settings are appended after inherited GIT_CONFIG pairs", () => {
    const empty = noAutomaticMaintenance({});
    expect(empty).toEqual({
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "maintenance.auto", GIT_CONFIG_VALUE_0: "false",
      GIT_CONFIG_KEY_1: "gc.auto", GIT_CONFIG_VALUE_1: "0",
    });
    expect(noAutomaticMaintenance({ GIT_CONFIG_COUNT: "0" })).toEqual(empty);
    expect(noAutomaticMaintenance({ GIT_CONFIG_COUNT: "" })).toEqual(empty);
    const inherited = {
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "Inherited",
      GIT_CONFIG_KEY_1: "core.editor", GIT_CONFIG_VALUE_1: "true",
    };
    expect(noAutomaticMaintenance(inherited)).toEqual({
      ...inherited,
      GIT_CONFIG_COUNT: "4",
      GIT_CONFIG_KEY_2: "maintenance.auto", GIT_CONFIG_VALUE_2: "false",
      GIT_CONFIG_KEY_3: "gc.auto", GIT_CONFIG_VALUE_3: "0",
    });
    for (const bad of ["two", "-1", "1.5", " 2"]) {
      expect(() => noAutomaticMaintenance({ GIT_CONFIG_COUNT: bad })).toThrow("GIT_CONFIG_COUNT is not a non-negative integer");
    }
  });

  test("the fixture's git reads maintenance off under an inherited config that turns it on", () => {
    const cwd = tempDir("flair-adk-maintenance-");
    const repo = join(cwd, "repo");
    const home = join(cwd, "home");
    mkdirSync(home);
    // Each of these would turn automatic maintenance on if it reached git: a
    // global config, an indexed GIT_CONFIG_* pair, and the legacy
    // GIT_CONFIG_PARAMETERS.
    writeFileSync(join(home, ".gitconfig"), "[maintenance]\n\tauto = true\n[gc]\n\tauto = 9999\n");
    const env = noAutomaticMaintenance({
      ...process.env,
      HOME: home,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "maintenance.auto", GIT_CONFIG_VALUE_0: "true",
      GIT_CONFIG_PARAMETERS: "'maintenance.auto=true' 'gc.auto=9999'",
    });
    const init = spawnSync("git", ["init", "-q", repo], { env, encoding: "utf8" });
    expect(init.status, init.stderr).toBe(0);
    for (const [key, expected] of [["maintenance.auto", "false"], ["gc.auto", "0"]] as const) {
      const read = spawnSync("git", ["-C", repo, "config", "--get", key], { env, encoding: "utf8" });
      expect(read.status, `${key}: ${read.stderr}`).toBe(0);
      expect(read.stdout.trim(), key).toBe(expected);
    }
  });

  for (const mode of ["accepted", "rejected", "fetch failure"] as const) {
    test(`ancestry guard: ${mode}`, () => {
      const cwd = tempDir("flair-adk-ancestry-");
      const origin = join(cwd, "origin");
      const checkout = join(cwd, "checkout");
      mkdirSync(origin);
      mkdirSync(checkout);
      function git(args: string[], dir: string, input?: string) {
        const result = spawnSync("git", args, { cwd: dir, input, encoding: "utf8", env: noAutomaticMaintenance() });
        if (result.status !== 0) throw new Error(result.stderr);
        return result.stdout.trim();
      }
      git(["init", "--bare", "-q"], origin);
      const tree = git(["hash-object", "-t", "tree", "-w", "--stdin"], origin, "");
      function commit(dir: string, message: string, parent?: string) {
        return git(["hash-object", "-t", "commit", "-w", "--stdin"], dir,
          `tree ${tree}\n${parent ? `parent ${parent}\n` : ""}author Fixture <fixture@example.test> 1700000000 +0000\ncommitter Fixture <fixture@example.test> 1700000000 +0000\n\n${message}\n`);
      }
      const accepted = commit(origin, "accepted");
      const main = commit(origin, "main", accepted);
      git(["update-ref", "refs/heads/main", main], origin);
      git(["init", "-q"], checkout);
      git(["remote", "add", "origin", mode === "fetch failure" ? join(cwd, "absent") : origin], checkout);
      const rejected = commit(checkout, "rejected");
      const sha = mode === "rejected" ? rejected : accepted;
      const result = spawnSync("bash", [shellScript(ancestry.run!)], {
        cwd: checkout, encoding: "utf8", env: { ...noAutomaticMaintenance(), GITHUB_SHA: sha },
      });
      const text = result.stdout + result.stderr;
      if (mode === "fetch failure") expect(result.status, text).not.toBe(0);
      else expect(result.status, text).toBe(mode === "accepted" ? 0 : 1);
      if (mode === "accepted") expect(text).toContain(`ok ${sha} is on main`);
      if (mode === "rejected") expect(text).toContain(`Commit ${sha} is not an ancestor of origin/main`);
      if (mode === "fetch failure") expect(text).not.toContain(" is on main");
    });
  }

  test("PyPI verification: default bound", () => {
    // The production limit is the fix for a good publish failing its verify: 20 lookups, 15 s apart, with neither
    // override set anywhere in the workflow. A stub sleep logs its argument instead of waiting.
    const w = workflow as unknown as { env?: Record<string, string> };
    const j = job as unknown as { env?: Record<string, string> };
    expect(w.env?.PYPI_VERIFY_ATTEMPTS).toBeUndefined();
    expect(w.env?.PYPI_VERIFY_INTERVAL).toBeUndefined();
    expect(j.env?.PYPI_VERIFY_ATTEMPTS).toBeUndefined();
    expect(j.env?.PYPI_VERIFY_INTERVAL).toBeUndefined();
    expect(verify.env).toEqual({ VERSION: "${{ needs.resolve.outputs.version }}" });
    const cwd = tempDir("flair-adk-pypi-bound-");
    const dist = join(cwd, "packages/adk-flair/dist");
    mkdirSync(dist, { recursive: true });
    for (const name of ["adk_flair-0.59.0-py3-none-any.whl", "adk_flair-0.59.0.tar.gz"]) writeFileSync(join(dist, name), `built ${name}`);
    // Lookups and sleeps go to ONE trace, so the assertion covers their order, not just their counts: a lookup
    // first, then a 15 s sleep before each of the other 19, and no sleep after the last.
    const trace = join(cwd, "trace");
    writeFileSync(join(cwd, "curl"), `#!/bin/bash
printf "lookup\\n" >> "$TRACE"
exit 22
`, { mode: 0o755 });
    writeFileSync(join(cwd, "sleep"), `#!/bin/bash
printf "sleep %s\\n" "$1" >> "$TRACE"
`, { mode: 0o755 });
    const env: Record<string, string | undefined> = { ...process.env, PATH: `${cwd}:${process.env.PATH}`, VERSION: "0.59.0", RUNNER_TEMP: cwd, TRACE: trace };
    delete env.PYPI_VERIFY_ATTEMPTS;
    delete env.PYPI_VERIFY_INTERVAL;
    // A startup file named by BASH_ENV would run before the step and could set the overrides again.
    delete env.BASH_ENV;
    const result = spawnSync("bash", [shellScript(verify.run!)], { cwd, encoding: "utf8", env });
    const text = result.stdout + result.stderr;
    expect(result.status, text).toBe(1);
    expect(readFileSync(trace, "utf8"), text).toBe("lookup\n" + "sleep 15\nlookup\n".repeat(19));
    expect(text).toContain("after 20 lookups");
  });

  test("PyPI verification: a lookup that succeeds but does not list a file yet waits 15 s before each retry", () => {
    // The default-bound test above covers a failed lookup. Here PyPI answers and lists only the sdist, so the wheel is
    // "not listed yet": that path must sleep the same 15 s between lookups.
    const cwd = tempDir("flair-adk-pypi-unlisted-");
    const dist = join(cwd, "packages/adk-flair/dist");
    mkdirSync(dist, { recursive: true });
    const names = ["adk_flair-0.59.0-py3-none-any.whl", "adk_flair-0.59.0.tar.gz"];
    for (const name of names) writeFileSync(join(dist, name), `built ${name}`);
    const sdist = { filename: names[1], digests: { sha256: createHash("sha256").update(`built ${names[1]}`).digest("hex") } };
    writeFileSync(join(cwd, "body.json"), JSON.stringify({ urls: [sdist] }));
    const trace = join(cwd, "trace");
    writeFileSync(join(cwd, "curl"), `#!/bin/bash
printf "lookup\\n" >> "$TRACE"
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output" ]; then cp "$BODY" "$2"; shift; fi
  shift
done
exit 0
`, { mode: 0o755 });
    writeFileSync(join(cwd, "sleep"), `#!/bin/bash
printf "sleep %s\\n" "$1" >> "$TRACE"
`, { mode: 0o755 });
    const env: Record<string, string | undefined> = { ...process.env, PATH: `${cwd}:${process.env.PATH}`, VERSION: "0.59.0", RUNNER_TEMP: cwd, TRACE: trace, BODY: join(cwd, "body.json") };
    delete env.PYPI_VERIFY_ATTEMPTS;
    delete env.PYPI_VERIFY_INTERVAL;
    // A startup file named by BASH_ENV would run before the step and could set the overrides again.
    delete env.BASH_ENV;
    const result = spawnSync("bash", [shellScript(verify.run!)], { cwd, encoding: "utf8", env });
    const text = result.stdout + result.stderr;
    expect(result.status, text).toBe(1);
    expect(readFileSync(trace, "utf8"), text).toBe("lookup\n" + "sleep 15\nlookup\n".repeat(19));
    expect(text).toContain(`::error::Missing PyPI file: ${names[0]} after 20 lookups.`);
  });

  // The step retries a lookup and a not-yet-listed file (PyPI's JSON API lags uploads); the tests run it with two
  // attempts and no sleep, and count lookups: a mismatch or a lookup body that is not JSON must fail on the first one.
  const expectedLookups = { "complete": 1, "listed on retry": 2, "missing wheel": 2, "missing sdist": 2, "wheel mismatch": 1, "sdist mismatch": 1, "sdist mismatch, wheel unlisted": 1, "lookup error": 2, "HTTP error": 2, "invalid JSON": 1, "two local wheels": 0 } as const;
  for (const scenario of ["complete", "listed on retry", "missing wheel", "missing sdist", "wheel mismatch", "sdist mismatch", "sdist mismatch, wheel unlisted", "lookup error", "HTTP error", "invalid JSON", "two local wheels"] as const) {
    test(`PyPI verification: ${scenario}`, () => {
      const cwd = tempDir("flair-adk-pypi-");
      const dist = join(cwd, "packages/adk-flair/dist");
      mkdirSync(dist, { recursive: true });
      const names = ["adk_flair-0.59.0-py3-none-any.whl", "adk_flair-0.59.0.tar.gz"];
      const files = names.map(filename => {
        const data = `built ${filename}`;
        writeFileSync(join(dist, filename), data);
        return { filename, digests: { sha256: createHash("sha256").update(data).digest("hex") } };
      });
      if (scenario === "two local wheels") writeFileSync(join(dist, "adk_flair-0.59.0-py3-none-other.whl"), "extra");
      const affected = scenario.includes("sdist") ? names[1] : names[0];
      const urls = scenario === "sdist mismatch, wheel unlisted"
        ? [{ ...files[1], digests: { sha256: "0".repeat(64) } }]
        : files.filter(file => !scenario.startsWith("missing") || file.filename !== affected)
          .map(file => scenario.endsWith("mismatch") && file.filename === affected ? { ...file, digests: { sha256: "0".repeat(64) } } : file);
      const args = join(cwd, "args");
      const count = join(cwd, "lookups");
      writeFileSync(join(cwd, "curl"), `#!/bin/bash
printf "%s\\n" "$@" > "$LOOKUP_ARGS"
printf "x" >> "$LOOKUP_COUNT"
body="$LOOKUP_BODY"
[ "$(wc -c < "$LOOKUP_COUNT")" -eq 1 ] && [ -n "$LOOKUP_BODY_FIRST" ] && body="$LOOKUP_BODY_FIRST"
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output" ]; then printf "%s" "$body" > "$2"; shift; fi
  shift
done
exit "$LOOKUP_EXIT"
`, { mode: 0o755 });
      const result = spawnSync("bash", [shellScript(verify.run!)], {
        cwd, encoding: "utf8",
        // BASH_ENV is cleared: a startup file it names would run before the step and could reset these settings.
        env: { ...process.env, BASH_ENV: undefined, PATH: `${cwd}:${process.env.PATH}`, VERSION: "0.59.0", RUNNER_TEMP: cwd, LOOKUP_ARGS: args,
          LOOKUP_COUNT: count, PYPI_VERIFY_ATTEMPTS: "2", PYPI_VERIFY_INTERVAL: "0",
          LOOKUP_BODY_FIRST: scenario === "listed on retry" ? JSON.stringify({ urls: files.slice(0, 1) }) : "",
          LOOKUP_BODY: scenario === "invalid JSON" ? "invalid" : JSON.stringify({ urls }),
          LOOKUP_EXIT: scenario === "lookup error" ? "7" : scenario === "HTTP error" || scenario === "two local wheels" ? "22" : "0" },
      });
      const text = result.stdout + result.stderr;
      expect(result.status, text).toBe(scenario === "complete" || scenario === "listed on retry" ? 0 : 1);
      expect(existsSync(count) ? readFileSync(count, "utf8").length : 0, text).toBe(expectedLookups[scenario]);
      if (expectedLookups[scenario] > 0) {
        const request = readFileSync(args, "utf8");
        expect(request).toContain("https://pypi.org/pypi/adk-flair/0.59.0/json\n");
        expect(request).toContain("--fail\n");
        expect(request).toContain("--max-time\n30\n");
      }
      if (scenario === "complete" || scenario === "listed on retry") {
        for (const file of files) expect(text).toContain(`Verified ${file.filename}: ${file.digests.sha256}`);
      }
      if (scenario.startsWith("missing")) expect(text).toContain(`::error::Missing PyPI file: ${affected} after 2 lookups.`);
      if (scenario.includes("mismatch")) expect(text).toContain(`SHA256 mismatch for PyPI file: ${affected}`);
      if (scenario === "two local wheels") expect(text).toContain("::error::Expected one locally built wheel and one sdist.");
      if (scenario.endsWith("error")) expect(text).toContain("::error::PyPI lookup failed for adk-flair 0.59.0 after 2 lookups.");
      if (scenario === "invalid JSON") expect(text).toContain("::error::Invalid PyPI file list");
    });
  }

  for (const ref of ["v0.59.0", "adk-flair-v0.59.0", "adk-flair-v0.59.0-rc.1"]) {
    const version = ref.replace(/^(adk-flair-)?v/, "");
    test(`${ref} proceeds with a matching pyproject`, () => {
      const result = runVersion(ref, version);
      expect(result.status, result.text).toBe(0);
      expect(result.version).toBe(version);
    });
  }

  for (const ref of ["v0.59.0", "adk-flair-v0.59.0"]) {
    test(`${ref} refuses a mismatching pyproject and names both versions`, () => {
      const result = runVersion(ref, "0.58.0");
      expect(result.status).toBe(1);
      expect(result.text).toContain("pyproject.toml version is 0.58.0");
      expect(result.text).toContain("expected 0.59.0");
    });
  }

  for (const ref of ["v0.59", "adk-flair-v0.59", "adk-flair-vv0.59.0", "v0.59.0;exit 0"]) {
    test(`${ref} fails semver validation`, () => {
      const result = runVersion(ref, "0.59.0");
      expect(result.status).toBe(1);
      expect(result.text).toContain("Invalid version");
    });
  }

  test("dispatch resolves the input and still requires the pyproject version to match", () => {
    expect(runVersion("main", "0.59.0", "0.59.0").status).toBe(0);
    const mismatch = runVersion("main", "0.58.0", "0.59.0");
    expect(mismatch.status).toBe(1);
    expect(mismatch.text).toContain("pyproject.toml version is 0.58.0");
    expect(mismatch.text).toContain("expected 0.59.0");
    expect(runVersion("main", "0.59.0", "invalid").status).toBe(1);
  });
});
