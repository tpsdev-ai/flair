import { databases } from "harper";
import { allowVerified, allowAdmin } from "./agent-auth.js";
import { wholePathId } from "./path-id.js";

/**
 * Instance is read-only reference data for agents (flair_agent grant: read only).
 * Verified agents + admin may read; writes are admin/internal only. Self-authorizes
 * now that the global gate is non-rejecting (anonymous denied).
 */
export class Instance extends (databases as any).flair.Instance {
  /** The path is the row id, whatever it ends with (path-id.ts, flair#3562). */
  static parsePath = wholePathId;

  allowRead()   { return allowVerified((this as any).getContext?.()); }
  allowCreate() { return allowAdmin((this as any).getContext?.()); }
  allowUpdate() { return allowAdmin((this as any).getContext?.()); }
  allowDelete() { return allowAdmin((this as any).getContext?.()); }
}
