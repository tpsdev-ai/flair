import { databases } from "harper";
import { allowAdmin } from "./agent-auth.js";
import { wholePathId } from "./path-id.js";

/**
 * OAuthClient holds registered OAuth client records (incl. secrets) — admin/system
 * only, no agent grant. OAuth endpoints (OAuthRegister/Authorize/Token) read+write
 * clients through the raw table rather than this resource, so the OAuth flows keep
 * working; direct anonymous table access is denied. Self-authorizes now that the
 * global gate is non-rejecting.
 */
export class OAuthClient extends (databases as any).flair.OAuthClient {
  /** The path is the row id, whatever it ends with (path-id.ts, flair#3562). */
  static parsePath = wholePathId;

  allowRead()   { return allowAdmin((this as any).getContext?.()); }
  allowCreate() { return allowAdmin((this as any).getContext?.()); }
  allowUpdate() { return allowAdmin((this as any).getContext?.()); }
  allowDelete() { return allowAdmin((this as any).getContext?.()); }
}
