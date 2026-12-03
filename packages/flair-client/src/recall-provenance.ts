/**
 * recall-provenance.ts — the client-side renderer for a recalled memory's
 * author and host-source pointer (flair#1940 slice 3b).
 *
 * PURE: it imports only this package's own agent-id rule. The stdio MCP
 * adapter renders these strings into model context, so every part of a
 * rendered value comes from a checked vocabulary: an author must pass the
 * agent-id rule, and a pointer renders only when its v is 1, its (host, kind)
 * is one of the A2 pairs and its id matches the A2 grammar. A newer server's
 * pair or pointer version renders as nothing on an older client. The client
 * does not check a pointer's url or any other field, and none of them is
 * placed in the text.
 *
 * The constants below are verbatim copies of the server's
 * resources/host-source-citation.ts and resources/host-source.ts;
 * test/unit/flair-client-host-source-citation-drift.test.ts keeps them equal.
 */

import { isValidAgentId } from "./agent-id-rule.js";

/** The citation format template (A6), copied from the server. */
export const HOST_SOURCE_CITATION_FORMAT = "[via {host}/{kind} {id8} (unverified)]";

/** The number of id characters shown (A6), copied from the server. */
export const HOST_SOURCE_ID_DISPLAY_CHARS = 8;

/** The marker rendered in place of a pointer the reader may not see (A3),
 *  copied from the server. */
export const HOST_SOURCE_WITHHELD_CITATION = "[via withheld]";

/** The host/kind PAIRS the server accepts (A2's initial set), copied verbatim
 *  from resources/host-source.ts. */
export const HOST_SOURCE_PAIRS = Object.freeze([
  { host: "openclaw", kind: "run" },
  { host: "cursor", kind: "launch" },
  { host: "codex", kind: "turn" },
] as const);

/** The id grammar (A2), copied verbatim from resources/host-source.ts. */
export const HOST_SOURCE_ID_RE = /^[A-Za-z0-9._:/@#-]{1,256}$/;

const PAIR_KEYS = new Set(HOST_SOURCE_PAIRS.map(({ host, kind }) => `${host}/${kind}`));

/** The value a read joins onto a record: the validated pointer object, the
 *  withheld literal, or nothing. */
export type RenderedHostSource =
  | { v?: number; host: string; kind: string; id: string; url?: string }
  | "withheld"
  | typeof HOST_SOURCE_WITHHELD_CITATION
  | null
  | undefined;

/**
 * Render the citation for one server-returned pointer value, or null when
 * there is nothing the client can safely render. `"withheld"` renders the
 * withheld marker. An object renders only when v is 1, (host, kind) is in the
 * copied pair set and id matches the copied grammar; otherwise it renders
 * nothing. The preformatted withheld marker renders itself, as on the server.
 * A pointer's url and other fields are not checked and never rendered.
 */
export function formatHostSourceCitation(value: RenderedHostSource): string | null {
  if (value === "withheld" || value === HOST_SOURCE_WITHHELD_CITATION) {
    return HOST_SOURCE_WITHHELD_CITATION;
  }
  if (!value || typeof value !== "object") return null;
  const { v, host, kind, id } = value as { v?: unknown; host?: unknown; kind?: unknown; id?: unknown };
  if (v !== 1) return null;
  if (typeof host !== "string" || typeof kind !== "string" || typeof id !== "string") return null;
  if (!PAIR_KEYS.has(`${host}/${kind}`)) return null;
  if (!HOST_SOURCE_ID_RE.test(id)) return null;
  return HOST_SOURCE_CITATION_FORMAT
    .replace("{host}", host)
    .replace("{kind}", kind)
    .replace("{id8}", id.slice(0, HOST_SOURCE_ID_DISPLAY_CHARS));
}

/**
 * Render the author attribution for a memory, or null when the author is
 * absent or is the reader. A different author that passes this package's
 * agent-id rule renders `[via <author>]`; one that fails it renders the fixed
 * `[via another agent]`, so the raw value never reaches the text.
 */
export function formatAuthorAttribution(author: unknown, readerAgentId: string): string | null {
  if (author === undefined || author === null) return null;
  if (author === readerAgentId) return null;
  return isValidAgentId(author) ? `[via ${String(author)}]` : "[via another agent]";
}
