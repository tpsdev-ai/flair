import { databases } from "harper";
import { allowAdmin } from "./agent-auth.js";
import { wholePathId } from "./path-id.js";

/**
 * Peer holds federation peer records (URLs + credentials) — system/admin data,
 * no agent grant. Before the auth flip the global gate was its only protection;
 * the non-rejecting gate means it must self-authorize. Admin/internal only on
 * every path. (Federation pairing/sync use dedicated endpoints — FederationPair,
 * FederationSync — not direct Peer table access.)
 */
export class Peer extends (databases as any).flair.Peer {
  /** The path is the row id, whatever it ends with (path-id.ts, flair#3562). */
  static parsePath = wholePathId;

  allowRead()   { return allowAdmin((this as any).getContext?.()); }
  allowCreate() { return allowAdmin((this as any).getContext?.()); }
  allowUpdate() { return allowAdmin((this as any).getContext?.()); }
  allowDelete() { return allowAdmin((this as any).getContext?.()); }
}
