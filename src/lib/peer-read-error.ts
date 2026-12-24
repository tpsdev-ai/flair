import { ApiHttpError, ApiRequestTimeout } from "./auth-resolve.js";

/**
 * Format a peer-read failure as an HTTP status, the time limit it reached or a
 * fixed error-type label.
 * Omit error text, which can carry a server body or local path (flair#2921).
 */
export function formatPeerReadError(err: unknown): string {
  if (err instanceof ApiHttpError) {
    return Number.isInteger(err.status) ? `HTTP ${err.status}` : "Error";
  }
  if (err instanceof ApiRequestTimeout) return `no complete answer within ${err.deadlineMs / 1000} s`;
  if (err instanceof TypeError) return "TypeError";
  if (err instanceof RangeError) return "RangeError";
  if (err instanceof SyntaxError) return "SyntaxError";
  if (err instanceof DOMException) {
    if (err.name === "AbortError") return "AbortError";
    if (err.name === "TimeoutError") return "TimeoutError";
    return "DOMException";
  }
  return "Error";
}
