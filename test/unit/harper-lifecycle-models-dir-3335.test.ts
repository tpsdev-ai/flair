import { describe, expect, test, spyOn } from "bun:test";
import * as childProcess from "node:child_process";
import { join } from "node:path";
import { startHarper } from "../helpers/harper-lifecycle";

async function capturedChildEnv(opts: Parameters<typeof startHarper>[0]) {
  let capturedEnv: Record<string, string | undefined> | undefined;
  const sentinel = new Error("stop-after-spawn-capture");
  const spawnSpy = spyOn(childProcess, "spawn").mockImplementation(((_cmd: unknown, _args: unknown, spawnOpts?: { env?: Record<string, string | undefined> }) => {
    capturedEnv = spawnOpts?.env;
    throw sentinel;
  }) as typeof childProcess.spawn);

  try {
    await expect(startHarper(opts)).rejects.toThrow("stop-after-spawn-capture");
  } finally {
    spawnSpy.mockRestore();
  }
  expect(capturedEnv).toBeDefined();
  return capturedEnv!;
}

// An exported FLAIR_MODELS_DIR is a supported configuration that the helper
// keeps, so each case sets or clears it explicitly and restores it afterwards.
async function withParentModelsDir<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const saved = process.env.FLAIR_MODELS_DIR;
  if (value === undefined) delete process.env.FLAIR_MODELS_DIR;
  else process.env.FLAIR_MODELS_DIR = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.FLAIR_MODELS_DIR;
    else process.env.FLAIR_MODELS_DIR = saved;
  }
}

describe("flair#3335 — startHarper serverEnv FLAIR_MODELS_DIR removal", () => {
  test("removes FLAIR_MODELS_DIR from the spawned child's environment when set to undefined", async () => {
    const parentDir = join(process.cwd(), "test-parent-models-3335");
    const capturedEnv = await withParentModelsDir(parentDir, () =>
      capturedChildEnv({ serverEnv: { FLAIR_MODELS_DIR: undefined } }),
    );
    expect("FLAIR_MODELS_DIR" in capturedEnv).toBe(false);
  });

  test("an unrelated serverEnv key does not count as removal", async () => {
    const capturedEnv = await withParentModelsDir(undefined, () =>
      capturedChildEnv({
        env: { FLAIR_TEST_UNRELATED_HINT: "1" },
        serverEnv: { FLAIR_EPHEMERAL_TTL_HOURS: "6" },
      }),
    );
    expect(capturedEnv.FLAIR_MODELS_DIR).toBe(join(process.cwd(), "models"));
  });

  test("FLAIR_MODELS_DIR set to undefined through env is not a removal", async () => {
    // `env` is typed Record<string, string>; a caller that bypasses the type can
    // still pass undefined, and that must not remove the default.
    const envWithUndefined = { FLAIR_MODELS_DIR: undefined } as unknown as Record<string, string>;
    const capturedEnv = await withParentModelsDir(undefined, () =>
      capturedChildEnv({ env: envWithUndefined }),
    );
    expect(capturedEnv.FLAIR_MODELS_DIR).toBe(join(process.cwd(), "models"));
  });

  test("an exported FLAIR_MODELS_DIR reaches the child when serverEnv does not remove it", async () => {
    const parentDir = join(process.cwd(), "test-parent-models-3335");
    const capturedEnv = await withParentModelsDir(parentDir, () => capturedChildEnv({}));
    expect(capturedEnv.FLAIR_MODELS_DIR).toBe(parentDir);
  });
});
