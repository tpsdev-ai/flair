/**
 * flair-agent-role-boot.ts — attempts to provision the agent account at server start:
 * the `flair_agent` role with this release's grants, and the active
 * `flair-agent` user carrying it (src/lib/flair-agent-role.ts).
 *
 * Each worker runs `ensureFlairAgentAccount` once, through Harper's in-process
 * operations API. Verified non-admin agent requests on this worker wait for it
 * to settle, at most FLAIR_AGENT_ACCOUNT_WAIT_MS
 * (src/lib/flair-agent-account-ready.ts). A failure is logged with the
 * `[flair-agent-role]` marker and the server keeps serving; `flair doctor`
 * reports the account check's result, which can be UNVERIFIED.
 *
 * Plain module (no Resource export), loaded at boot like
 * resources/migration-boot.ts.
 */
import { server } from "harper";
import { ensureFlairAgentAccount, type RoleOperation } from "../src/lib/flair-agent-role.js";
import { FLAIR_AGENT_ACCOUNT_WAIT_MS, holdAgentRequestsUntil } from "../src/lib/flair-agent-account-ready.js";

/** Provisions the account on the next turn; returns the provisioning, which never rejects. */
export function scheduleFlairAgentAccountProvisioning(
  op?: RoleOperation,
  limitMs: number = FLAIR_AGENT_ACCOUNT_WAIT_MS,
): Promise<void> {
  const run: RoleOperation = op ?? ((body) => server.operation(body, { user: null }, false));
  const started = new Promise<void>((resolve) => setImmediate(resolve));
  const provisioning = started.then(() => ensureFlairAgentAccount(run)).then(
    ({ writes }) => {
      if (writes.length > 0) console.log(`[flair-agent-role] the agent account was provisioned (${writes.join(", ")})`);
    },
    (err) => {
      console.error(
        "[flair-agent-role] the agent account could not be provisioned. " +
          "Remedy: fix the cause named here, then restart Flair (flair restart); `flair doctor` reports the account check's result",
        { err: err instanceof Error ? err.message : String(err) },
      );
    },
  );
  void holdAgentRequestsUntil(started, provisioning, limitMs).then((outcome) => {
    if (outcome === "timed-out") {
      console.error(
        `[flair-agent-role] the agent account's provisioning had not finished after ${limitMs} ms; agent requests no longer wait for it`,
      );
    }
  });
  return provisioning;
}

scheduleFlairAgentAccountProvisioning();
