/**
 * The server environment a spawned Harper needs for one harness run.
 * `startHarper` no longer forwards inherited non-allowlisted FLAIR_* variables,
 * so the per-run strategy flags are passed explicitly. The model-file override
 * is added here only when the caller resolved one; an inherited value is not
 * read.
 */
export function harnessServerEnv(
  extra: Record<string, string | undefined> = {},
  modelPath?: string,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...extra };
  if (modelPath !== undefined) env.FLAIR_RECALL_HARNESS_MODEL_PATH = modelPath;
  return env;
}
