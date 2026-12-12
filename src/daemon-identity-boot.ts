/** Harper plugin for main-thread daemon identity publication (flair#3370). */
import { isMainThread } from "node:worker_threads";
import { publishDaemonSidecar } from "./lib/daemon-sidecar.js";
import {
  formatThrown,
  readHarperRuntimeIdentity,
  type HarperRuntimeIdentity,
} from "./lib/harper-runtime-identity.js";

export const DAEMON_IDENTITY_BOOT_SYMBOL = Symbol.for("flair.daemonIdentityBoot.published");

export interface PublishDaemonIdentityOptions {
  /** Test seam: supply the identity instead of reading the running host. */
  readIdentity?: () => HarperRuntimeIdentity | null;
  /** Receive boot warnings, separate from adapter warnings. */
  warn?: (message: string) => void;
}

/**
 * Main-thread evaluations sharing `process` share one attempt.
 * Mark before reading identity so a refusal does not trigger a retry.
 */
export function publishDaemonIdentityOnce(options: PublishDaemonIdentityOptions = {}): boolean {
  if (!isMainThread) return false;

  const state = process as unknown as Record<symbol, unknown>;
  if (state[DAEMON_IDENTITY_BOOT_SYMBOL]) return false;
  state[DAEMON_IDENTITY_BOOT_SYMBOL] = true;

  const warn = (message: string): void => {
    try {
      (options.warn ?? console.warn)(message);
    } catch {
      // A warning failure must not interrupt boot.
    }
  };

  try {
    const identity = (options.readIdentity ?? readHarperRuntimeIdentity)();
    if (identity === null) return false;
    const publication = publishDaemonSidecar(identity.root, process.pid, identity.port, {
      flairVersion: identity.flairVersion,
    });
    if (publication.published === false) {
      warn(`daemon identity was not published (${publication.stage}): ${publication.reason}`);
      return false;
    }
    return true;
  } catch (err) {
    warn(`daemon identity publication failed: ${formatThrown(err)}`);
    return false;
  }
}

publishDaemonIdentityOnce();
