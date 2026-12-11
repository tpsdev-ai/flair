/**
 * Harper plugin entry that publishes the daemon identity sidecar once, from
 * the process that owns the data directory (flair#3370 slice 2b).
 *
 * Harper's loader imports this module in every worker as well as on the main
 * thread; only the main thread owns the data directory, so a worker import
 * returns before any runtime lookup. The module is synchronous by design: the
 * publication decision is made during evaluation, before Harper's main-thread
 * components start.
 */
import { isMainThread } from "node:worker_threads";
import { publishDaemonSidecar } from "./lib/daemon-sidecar.js";
import {
  harperWarning,
  readHarperRuntimeIdentity,
  type HarperRuntimeIdentity,
} from "./lib/harper-runtime-identity.js";

/** Stable registry key: a re-evaluated module still sees the same publication. */
export const DAEMON_IDENTITY_BOOT_SYMBOL = Symbol.for("flair.daemonIdentityBoot.published");

export interface PublishDaemonIdentityOptions {
  /** Test seam: supply the identity instead of reading the running host. */
  readIdentity?: () => HarperRuntimeIdentity | null;
  /** Test seam: receive refusal and failure warnings. */
  warn?: (message: string) => void;
}

function messageOf(err: unknown): string {
  const message = (err as { message?: unknown })?.message;
  return typeof message === "string" && message.length > 0 ? message : String(err);
}

/**
 * Publish `flair-daemon.json` for this process at most once. Returns whether
 * this call published. Marked before the attempt, so a rejected publication is
 * not retried by a later evaluation.
 */
export function publishDaemonIdentityOnce(options: PublishDaemonIdentityOptions = {}): boolean {
  if (!isMainThread) return false;

  const state = globalThis as unknown as Record<symbol, unknown>;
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
    warn(`daemon identity publication failed: ${messageOf(err)}`);
    return false;
  }
}

publishDaemonIdentityOnce();
