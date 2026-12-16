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

describe("flair#3335 — startHarper serverEnv FLAIR_MODELS_DIR removal", () => {
  test("removes FLAIR_MODELS_DIR from the spawned child's environment when set to undefined", async () => {
    const capturedEnv = await capturedChildEnv({ serverEnv: { FLAIR_MODELS_DIR: undefined } });
    expect("FLAIR_MODELS_DIR" in capturedEnv).toBe(false);
  });

  test("an unrelated serverEnv key does not count as removal", async () => {
    const capturedEnv = await capturedChildEnv({
      env: { FLAIR_TEST_UNRELATED_HINT: "1" },
      serverEnv: { FLAIR_EPHEMERAL_TTL_HOURS: "6" },
    });
    expect(capturedEnv.FLAIR_MODELS_DIR).toBe(join(process.cwd(), "models"));
  });
});
