/**
 * flair-agent-account-ready.ts — the gate's wait on this worker's start-time
 * provisioning of the agent account. resources/flair-agent-role-boot.ts sets
 * what to wait on; resources/auth-middleware.ts waits before it resolves a
 * verified non-admin agent to the `flair-agent` user. With nothing set, there
 * is no wait. No Harper imports.
 */

/** The longest a request waits for provisioning, counted from when provisioning starts. */
export const FLAIR_AGENT_ACCOUNT_WAIT_MS = 5_000;

let settled: Promise<void> = new Promise<void>((resolve) => resolve());

/**
 * Makes `flairAgentAccountSettled()` wait for `provisioning` to settle, at most
 * `limitMs` after `started` resolves. Resolves "settled" or "timed-out"; never
 * rejects.
 */
export function holdAgentRequestsUntil(
  started: Promise<unknown>,
  provisioning: Promise<unknown>,
  limitMs: number = FLAIR_AGENT_ACCOUNT_WAIT_MS,
): Promise<"settled" | "timed-out"> {
  const done = provisioning.then(() => "settled" as const, () => "settled" as const);
  const outcome = started.then(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<"timed-out">((resolve) => {
      timer = setTimeout(() => resolve("timed-out"), limitMs);
      (timer as { unref?: () => void }).unref?.();
    });
    return Promise.race([done, limit]).finally(() => clearTimeout(timer));
  }, () => done);
  settled = outcome.then(() => undefined);
  return outcome;
}

/** Resolves once this worker's start-time provisioning has settled or its wait limit has passed. */
export function flairAgentAccountSettled(): Promise<void> {
  return settled;
}
