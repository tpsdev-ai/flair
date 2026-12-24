/** flair#3541: the CI containers read the embedding model their job fetched, and a lane that does not says so. */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load as loadYaml } from "js-yaml";
import { nodeBin } from "../helpers/node-runtime.js";
import { fetchedModels } from "../../scripts/ci/container-model-check.mjs";

const REPO = join(import.meta.dir, "../..");
const STARTED = "2026-01-02T03:04:05.123456789Z";
const base = mkdtempSync(join(tmpdir(), "flair-3541-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("container-model-check (#3541)", () => {
  const dir = join(base, "models");
  const root = join(base, "root");
  const env = { FLAIR_MODELS_DIR: dir, ROOTPATH: root };
  const sha = createHash("sha256").update("model bytes").digest("hex");
  const checksums = `# a comment\n\nother.gguf ${"0".repeat(64)} # 2 bytes\nmodel.gguf ${sha} # 11 bytes\n`;
  /** A file written `seconds` after the container started (before it, when negative). */
  const file = (path: string, seconds: number, bytes = "model bytes"): void => {
    writeFileSync(path, bytes);
    const at = Date.parse(STARTED) / 1000 + seconds;
    utimesSync(path, at, at);
  };
  const run = (over: Partial<Parameters<typeof fetchedModels>[0]> = {}) => () =>
    fetchedModels({ env, startedAt: STARTED, checksums, ...over });

  beforeEach(() => {
    for (const path of [dir, root]) rmSync(path, { recursive: true, force: true });
    mkdirSync(dir);
    mkdirSync(join(root, "models"), { recursive: true });
    file(join(dir, "model.gguf"), -60);
  });

  test("passes for the pinned model that was there before the container started", () => {
    expect(run()()).toEqual([join(dir, "model.gguf")]);
    rmSync(root, { recursive: true });
    file(join(dir, "notes.txt"), 60);
    expect(run()()).toEqual([join(dir, "model.gguf")]);
  });

  test("fails when the same bytes arrived after the start, in either directory, complete or not", () => {
    for (const path of [join(dir, "model.gguf"), join(dir, "model.gguf.downloading"), join(root, "models", "model.gguf")]) {
      file(path, 1);
      expect(run()).toThrow(`the container downloaded a model itself: ${path} is newer than the container`);
      rmSync(path);
    }
  });

  test("fails for other bytes, for a model without a pin, for no model and for a directory that does not exist", () => {
    file(join(dir, "model.gguf"), -60, "other bytes");
    expect(run()).toThrow(`pinned is ${sha}`);
    // Every pinned file is hashed, whichever the directory lists first.
    for (const name of ["model.gguf", "second.gguf"]) file(join(dir, name), -60);
    for (const name of ["model.gguf", "second.gguf"]) {
      file(join(dir, name), -60, "other bytes");
      expect(run({ checksums: `${checksums}second.gguf ${sha}\n` })).toThrow(`${join(dir, name)} has sha256`);
      file(join(dir, name), -60);
    }
    rmSync(join(dir, "second.gguf"));
    // Beside the pinned model, and alone: the embedding package can prefer the other name.
    file(join(dir, "model.gguf"), -60);
    file(join(dir, "hf_model.gguf"), -60);
    expect(run()).toThrow(`${join(dir, "hf_model.gguf")} has no pinned sha256`);
    rmSync(join(dir, "model.gguf"));
    expect(run()).toThrow(`${join(dir, "hf_model.gguf")} has no pinned sha256`);
    rmSync(join(dir, "hf_model.gguf"));
    expect(run()).toThrow(`no pinned model in ${dir}`);
    rmSync(dir, { recursive: true });
    expect(run()).toThrow(`no pinned model in ${dir}`);
  });

  test("fails when a setting or the start time is missing, and when a directory cannot be read", () => {
    expect(run({ env: { ROOTPATH: root } })).toThrow("FLAIR_MODELS_DIR is not set in the container");
    expect(run({ env: { FLAIR_MODELS_DIR: dir } })).toThrow("ROOTPATH is not set in the container");
    for (const startedAt of ["", undefined]) expect(run({ startedAt })).toThrow("not a container start time");
    expect(run({ env: { ...env, FLAIR_MODELS_DIR: join(dir, "model.gguf") } })).toThrow("ENOTDIR");
  });

  test("as a script, also through a link, it reads the pinned list beside it, and prints and exits with the result", () => {
    const beside = join(base, "ci");
    mkdirSync(beside);
    copyFileSync(join(REPO, "scripts/ci/container-model-check.mjs"), join(beside, "container-model-check.mjs"));
    symlinkSync(beside, join(base, "linked"));
    const script = join(base, "linked", "container-model-check.mjs");
    writeFileSync(join(beside, "model-checksums.txt"), checksums);
    const call = () => {
      const { status, stdout, stderr } = spawnSync(nodeBin(), [script, STARTED], {
        env: { ...process.env, ...env }, encoding: "utf8", timeout: 10_000,
      });
      return [status, stdout, stderr];
    };
    expect(call()).toEqual([0, `PASS: the container has the fetched model and downloaded none itself: ${join(dir, "model.gguf")}\n`, ""]);
    file(join(dir, "model.gguf"), 1);
    expect(call()).toEqual([1, "", `FAIL: the container downloaded a model itself: ${join(dir, "model.gguf")} is newer than the container\n`]);
    rmSync(join(dir, "model.gguf"));
    expect(call()).toEqual([1, "", `FAIL: no pinned model in ${dir}\n`]);
  }, 30_000);

  test("both container lanes pass the directory the job fetched into and run the check without a condition", () => {
    interface Step { name?: string; if?: unknown; "continue-on-error"?: unknown; run?: string; env?: Record<string, string> }
    const steps = (file: string, job: string): Step[] =>
      (loadYaml(readFileSync(join(REPO, ".github/workflows", file), "utf8")) as { jobs: Record<string, { steps: Step[] }> }).jobs[job].steps;
    const check = "node /flair/scripts/ci/container-model-check.mjs";
    for (const [file, job, checkedBy] of [["test.yml", "test-integration", "bash test/e2e-cli.sh"], ["smoke.yml", "smoke", check]] as const) {
      const all = steps(file, job);
      const at = (text: string): number => all.findIndex((step) => step.run?.includes(text));
      const fetchAt = at('fetch-model.sh" nomic-embed-text-v1.5.Q4_K_M.gguf "$GITHUB_WORKSPACE/models"');
      const startAt = at("docker run -d");
      expect(fetchAt).toBeGreaterThanOrEqual(0);
      expect(startAt).toBeGreaterThan(fetchAt);
      expect(all[startAt].run).toContain("-v ${{ github.workspace }}:/flair ");
      expect(all[startAt].run).toContain("-e FLAIR_MODELS_DIR=/flair/models ");
      expect(at(checkedBy)).toBeGreaterThan(startAt);
      const step = all[at(checkedBy)];
      expect([step.if, step["continue-on-error"]]).toEqual([undefined, undefined]);
      // e2e-cli.sh skips the check when it is not told the container's name.
      if (checkedBy !== check) expect(all[startAt].run).toMatch(new RegExp(`--name ${step.env?.FLAIR_E2E_CONTAINER} \\\\\n`));
    }
    // The whole command: the start time comes from docker, and nothing after it hides the result.
    const started = (container: string): string => `"$(docker inspect -f '{{.State.StartedAt}}' ${container})"\n`;
    expect(steps("smoke.yml", "smoke").map((step) => step.run))
      .toContain(`docker exec harper-flair-smoke ${check} \\\n  ${started("harper-flair-smoke")}`);
  });

  test("e2e-cli.sh runs the check after the first embedding, and also when the wait for it fails", () => {
    const bin = join(base, "bin");
    const calls = join(base, "calls");
    mkdirSync(bin);
    const program = (name: string, body: string): void => writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    program("curl", "exit 0");
    program("node", `case "$1" in *embedding-readiness.mjs) exit "$READY";; esac\necho "node $(basename "$1") $2" >> "$CALLS"; exit 9`);
    program("docker", `echo "docker $*" >> "$CALLS"\ncase "$1" in inspect) echo ${STARTED};; logs) echo "the container's log"; echo "the container's errors" >&2; exit 1;; exec) echo "the check ran"; exit "$CHECK";; esac`);
    const inspect = "docker inspect -f {{.State.StartedAt}} box";
    const check = `docker exec box node /flair/scripts/ci/container-model-check.mjs ${STARTED}`;
    const run = (ready: number, checkExit: number, container?: string) => {
      writeFileSync(calls, "");
      const { status, stdout, stderr } = spawnSync("/bin/bash", [join(REPO, "test/e2e-cli.sh")], {
        encoding: "utf8", timeout: 20_000,
        env: { PATH: `${bin}:/usr/bin:/bin`, CALLS: calls, READY: `${ready}`, CHECK: `${checkExit}`, ...(container && { FLAIR_E2E_CONTAINER: container }) },
      });
      return { status, stdout, stderr, calls: readFileSync(calls, "utf8").trim().split("\n") };
    };
    // The wait fails: the log and the check, whatever they answer, then exit 1.
    for (const checkExit of [0, 1]) {
      const failed = run(1, checkExit, "box");
      expect([failed.status, failed.calls]).toEqual([1, ["docker logs --tail 40 box", inspect, check]]);
      for (const text of ["FAIL: embedding readiness", "the container's log", "the container's errors", "the check ran"]) expect(failed.stdout).toContain(text);
    }
    expect(run(1, 0)).toMatchObject({ status: 1, stderr: "", calls: [""] });
    // The wait succeeds: a failed check ends the script, a passed one lets it go on to the CLI.
    expect(run(0, 1, "box")).toMatchObject({ status: 1, calls: [inspect, check] });
    expect(run(0, 0, "box")).toMatchObject({ status: 9, calls: [inspect, check, "node cli.js status"] });
    expect(run(0, 0)).toMatchObject({ status: 9, calls: ["node cli.js status"] });
  }, 130_000);
});
