import { describe, expect, test, spyOn } from "bun:test";
import * as childProcess from "node:child_process";
import { startHarper } from "../helpers/harper-lifecycle";

describe("flair#3335 — startHarper serverEnv FLAIR_MODELS_DIR removal", () => {
  test("removes FLAIR_MODELS_DIR from the spawned child's environment when set to undefined", async () => {
    let capturedEnv: Record<string, string | undefined> | undefined;
    const sentinel = new Error("stop-after-spawn-capture");
    const spawnSpy = spyOn(childProcess, "spawn").mockImplementation(((_cmd: unknown, _args: unknown, opts?: { env?: Record<string, string | undefined> }) => {
      capturedEnv = opts?.env;
      throw sentinel;
    }) as typeof childProcess.spawn);

    try {
      await expect(
        startHarper({ serverEnv: { FLAIR_MODELS_DIR: undefined } }),
      ).rejects.toThrow("stop-after-spawn-capture");

      expect(capturedEnv).toBeDefined();
      expect("FLAIR_MODELS_DIR" in capturedEnv!).toBe(false);
    } finally {
      spawnSpy.mockRestore();
    }
  });
});
