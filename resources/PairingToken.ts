import { databases } from "harper";
import { allowAdmin } from "./agent-auth.js";
import { wholePathId } from "./path-id.js";

/**
 * PairingToken holds one-time federation pairing secrets — admin/system only,
 * no agent grant. The FederationPair endpoint consumes tokens via internal calls
 * through the raw table rather than this resource, so dedicated flows keep working; direct anonymous
 * table access is denied. Self-authorizes now that the global gate is non-rejecting.
 */
export class PairingToken extends (databases as any).flair.PairingToken {
  /** The path is the row id, whatever it ends with (path-id.ts, flair#3562). */
  static parsePath = wholePathId;

  allowRead()   { return allowAdmin((this as any).getContext?.()); }
  allowCreate() { return allowAdmin((this as any).getContext?.()); }
  allowUpdate() { return allowAdmin((this as any).getContext?.()); }
  allowDelete() { return allowAdmin((this as any).getContext?.()); }
}
