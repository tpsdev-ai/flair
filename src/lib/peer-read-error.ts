import { ApiHttpError } from "./auth-resolve.js";

/**
 * Why a peer read failed, safe to print: the HTTP status of a response error,
 * the error's class name otherwise. Never the message, which can carry a
 * server body or a local path (flair#2921).
 */
export function formatPeerReadError(err: unknown): string {
  if (err instanceof ApiHttpError) return `HTTP ${err.status}`;
  if (err instanceof Error) return err.name || "Error";
  return "Error";
}
