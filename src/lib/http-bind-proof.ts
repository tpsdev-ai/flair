/**
 * http-bind-proof.ts — `flair doctor`'s warning for a configured HTTP bind the
 * credential guard's listener proof cannot accept for the `127.0.0.1` endpoint
 * that commands sending the admin password connect to (flair#3481).
 *
 * The proof's rule is a listener of the endpoint's own family, bound to the
 * endpoint's address exactly, or on Linux to that family's wildcard. So a `::`
 * listener never accepts the IPv4 endpoint on any platform, and `0.0.0.0`
 * accepts it only on Linux. A configured bind in either refused shape leaves every
 * command that sends the admin password to this instance — backup among them —
 * refusing with `unproven_local_instance`.
 *
 * Pure: the caller reads the configured host (the same env and persisted
 * `httpBind` `flair start` reads) and passes the platform.
 */
import { HTTP_WILDCARD_HOSTS } from "./http-bind.js";

export interface HttpBindProofFinding {
  /** Why the configured bind is unusable, and what stops working. */
  message: string;
  /** The one remedy that works: bind loopback. */
  remedy: string;
}

/** The wildcard family of a bind host, or null when it is not a wildcard. */
export function wildcardFamilyOfHttpBindHost(host: string): 4 | 6 | null {
  let h = host.trim();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (!HTTP_WILDCARD_HOSTS.has(h)) return null;
  return h.includes(":") ? 6 : 4;
}

/**
 * The doctor finding for a configured wildcard HTTP bind, or null when the host
 * is absent, not a wildcard, or accepted by the listener proof for the
 * `127.0.0.1` endpoint on `platform`.
 */
export function httpBindListenerProofFinding(
  host: string | null | undefined,
  platform: NodeJS.Platform,
): HttpBindProofFinding | null {
  if (host === null || host === undefined || host.trim() === "") return null;
  const family = wildcardFamilyOfHttpBindHost(host);
  if (family === null) return null;
  if (family === 4 && platform === "linux") return null;
  let shown = host.trim();
  if (shown.startsWith("[") && shown.endsWith("]")) shown = shown.slice(1, -1);
  return {
    message: `configured HTTP bind ${shown} is not accepted by the listener proof on ${platform}, ` +
      "so commands that send the admin password refuse to run — backup among them",
    remedy: "Bind Harper's HTTP listener to 127.0.0.1 (FLAIR_HTTP_BIND=127.0.0.1, or httpBind: 127.0.0.1 in ~/.flair/config.yaml) and restart it.",
  };
}
