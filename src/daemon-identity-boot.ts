/**
 * Harper plugin entry that publishes the daemon identity sidecar once, from
 * the process that owns the data directory (flair#3370 slice 2b).
 *
 * Only the main thread owns the data directory; an import on any other thread
 * returns before any runtime lookup. A main-thread import attempts publication
 * during evaluation.
 */
import { isMainThread } from "node:worker_threads";
import { publishDaemonSidecar } from "./lib/daemon-sidecar.js";
import {
  formatThrown,
  harperWarning,
  readHarperRuntimeIdentity,
  type HarperRuntimeIdentity,
} from "./lib/harper-runtime-identity.js";

/** Stable process-shared registry key: a re-evaluated module sees the same publication. */
export const DAEMON_IDENTITY_BOOT_SYMBOL = Symbol.for("flair.daemonIdentityBoot.published");

export interface PublishDaemonIdentityOptions {
  /** Test seam: supply the identity instead of reading the running host. */
  readIdentity?: () => HarperRuntimeIdentity | null;
  /** Test seam: receive refusal and failure warnings. */
  warn?: (message: string) => void;
}

/**
 * Publish `flair-daemon.json` for this process at most once. Returns whether
 * this call published. Marked before the attempt, so a rejected publication is
 * not retried by a later evaluation.
 */
export function publishDaemonIdentityOnce(options: PublishDaemonIdentityOptions = {}): boolean {
  if (!isMainThread) return false;

  const state = process as unknown as Record<symbol, unknown>;
  if (state[DAEMON_IDENTITY_BOOT_SYMBOL]) return false;
  state[DAEMON_IDENTITY_BOOT_SYMBOL] = true;

  const warn = (message: string): void => {
    try {
      (options.warn ?? harperWarning)(message);
    } catch {
      // A warning failure is contained with everything else.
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
