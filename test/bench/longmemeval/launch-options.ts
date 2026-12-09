/**
 * Launch options for the LongMemEval bench runners that execute at module
 * load, so a unit test cannot import the runner to reach its spawn. Each
 * returns the complete options object; the runner passes it verbatim as the
 * only argument.
 */
import type { StartHarperOptions } from "../../helpers/harper-lifecycle";

export function payloadAbLaunchOptions(repoRoot: string, installDir?: string): StartHarperOptions {
  return {
    cwd: process.env.LME_FLAIR_PKG_DIR ?? repoRoot,
    harperBinDir: process.env.LME_HARPER_BIN_DIR ?? repoRoot,
    // startHarper drops inherited non-allowlisted FLAIR_* variables, so the
    // arm's retrieval setting is passed explicitly.
    serverEnv: { FLAIR_HYBRID_RETRIEVAL: "true" },
    ...(installDir !== undefined ? { installDir } : {}),
  };
}

export function reproCanaryLaunchOptions(
  base: Pick<StartHarperOptions, "cwd" | "harperBinDir">,
  hybrid: boolean,
  installDir?: string,
): StartHarperOptions {
  return {
    ...base,
    // startHarper drops inherited non-allowlisted FLAIR_* variables, so the
    // mode is explicit.
    serverEnv: { FLAIR_HYBRID_RETRIEVAL: hybrid ? "true" : "false" },
    ...(installDir !== undefined ? { installDir } : {}),
  };
}
