/**
 * Launch options for the recall-eval runner. It passes the returned object
 * verbatim as the only argument.
 */
import type { StartHarperOptions } from "../../helpers/harper-lifecycle";

export function recallEvalLaunchOptions(repoRoot: string): StartHarperOptions {
  return {
    cwd: repoRoot,
    harperBinDir: repoRoot,
    // startHarper drops inherited non-allowlisted FLAIR_* variables, so the
    // hybrid setting is explicit.
    serverEnv: { FLAIR_HYBRID_RETRIEVAL: "true" },
  };
}
