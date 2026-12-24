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

  test("fails for other bytes, for no pinned model and for a directory that does not exist", () => {
    file(join(dir, "model.gguf"), -60, "other bytes");
    expect(run()).toThrow(`pinned is ${sha}`);
    rmSync(join(dir, "model.gguf"));
    file(join(dir, "unknown.gguf"), -60);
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
    expect(call()).toEqual([0, `PASS: the container read the fetched model ${join(dir, "model.gguf")}\n`, ""]);
    rmSync(join(dir, "model.gguf"));
    expect(call()).toEqual([1, "", `FAIL: no pinned model in ${dir}\n`]);
  }, 30_000);

  test("both container lanes pass the directory the job fetched into and run the check without a condition", () => {
    interface Step { name?: string; if?: unknown; "continue-on-error"?: unknown; run?: string }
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
    }
    expect(readFileSync(join(REPO, "test/e2e-cli.sh"), "utf8")).toContain(`docker exec "$FLAIR_E2E_CONTAINER" ${check}`);
  });
});
