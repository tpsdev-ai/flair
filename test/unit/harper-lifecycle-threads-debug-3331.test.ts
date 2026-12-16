// flair#3331 item 3 — when a suite opts out of the helper's THREADS_DEBUG
// guard, an ambient THREADS_DEBUG from the caller's shell must not reach
// Harper. Otherwise it can stand in for a launch channel that failed to pin
// the debugger off, and the real-Harper readback passes without testing it.
import { describe, expect, test } from "bun:test";
import { buildHarperServerEnv, omitInheritedThreadsDebug } from "../helpers/harper-lifecycle.ts";

describe("omitThreadsDebugGuard (flair#3331)", () => {
  test("with THREADS_DEBUG=false in the caller's environment and no explicit value, the spawned env has no THREADS_DEBUG", () => {
    const env = buildHarperServerEnv({ ...process.env, THREADS_DEBUG: "false" }, {});
    expect(env.THREADS_DEBUG).toBe("false");
    omitInheritedThreadsDebug(env, { env: {}, serverEnv: {} });
    expect(env.THREADS_DEBUG).toBeUndefined();
  });

  test("the caller's explicit env or serverEnv keeps its THREADS_DEBUG", () => {
    const cases = [
      { opts: { env: { THREADS_DEBUG: "true" } }, expected: "true" },
      { opts: { serverEnv: { THREADS_DEBUG: "false" } }, expected: "false" },
    ];
    for (const { opts, expected } of cases) {
      const env = buildHarperServerEnv({ THREADS_DEBUG: "false" }, opts);
      omitInheritedThreadsDebug(env, opts);
      expect(env.THREADS_DEBUG).toBe(expected);
    }
  });

  test("a serverEnv entry of undefined does not count as the caller setting it", () => {
    const env = buildHarperServerEnv({ THREADS_DEBUG: "false" }, { serverEnv: { THREADS_DEBUG: undefined } });
    expect(env.THREADS_DEBUG).toBeUndefined();
    omitInheritedThreadsDebug(env, { serverEnv: { THREADS_DEBUG: undefined } });
    expect(env.THREADS_DEBUG).toBeUndefined();
  });
});
