/**
 * flair-client-host-source-citation-drift.test.ts — flair#1940 slice 3b.
 *
 * `@tpsdev-ai/flair-client` is a standalone published package and cannot
 * import the repo's `resources/host-source.ts` or
 * `resources/host-source-citation.ts`, so `recall-provenance.ts` carries
 * verbatim copies of their constants, pair set and id grammar. This test runs
 * both sides over one corpus: the copies must be equal, and a server-accepted
 * pointer must render identically. Within this corpus, pointers refused for v,
 * host, kind or id render nothing on the client. The server validates optional
 * URLs and rejects unknown keys at write. The client ignores URL and extra-field
 * values, and tests show neither reaches the rendered text.
 */
import { describe, expect, test } from "bun:test";
import * as serverCite from "../../resources/host-source-citation.js";
import * as serverHost from "../../resources/host-source.js";
import * as client from "../../packages/flair-client/src/recall-provenance.js";

/** Pointers the server's validator accepts, covering each pair, the id
 *  grammar's allowed classes, both length boundaries and an optional url. */
const VALID: Array<{ v: 1; host: string; kind: string; id: string; url?: string }> = [
  { v: 1, host: "openclaw", kind: "run", id: "r" },
  { v: 1, host: "openclaw", kind: "run", id: "run-1a2b3c4d" },
  { v: 1, host: "cursor", kind: "launch", id: "launch_abc.def" },
  { v: 1, host: "codex", kind: "turn", id: "turn@host#1:2/3" },
  { v: 1, host: "cursor", kind: "launch", id: "x".repeat(256) },
  { v: 1, host: "openclaw", kind: "run", id: "run-1a2b3c4d", url: "https://example.invalid/run/1" },
];

/** Values the server's validator refuses; the client must render none. */
const INVALID: Array<{ what: string; value: Record<string, unknown> }> = [
  { what: "v of 2", value: { v: 2, host: "openclaw", kind: "run", id: "run-1a2b3c4d" } },
  { what: "v absent", value: { host: "openclaw", kind: "run", id: "run-1a2b3c4d" } },
  { what: "v as a string", value: { v: "1", host: "openclaw", kind: "run", id: "run-1a2b3c4d" } },
  { what: "id containing ]", value: { v: 1, host: "openclaw", kind: "run", id: "run-1a2b]]" } },
  { what: "id containing a space", value: { v: 1, host: "openclaw", kind: "run", id: "run 1a2b" } },
  { what: "id containing a newline", value: { v: 1, host: "openclaw", kind: "run", id: "run-1a2b\nc4d" } },
  { what: "id containing a backtick", value: { v: 1, host: "openclaw", kind: "run", id: "run`1a2b" } },
  { what: "id containing U+202E", value: { v: 1, host: "openclaw", kind: "run", id: "run\u202E1a2b" } },
  { what: "pair outside the set", value: { v: 1, host: "openclaw", kind: "turn", id: "run-1a2b3c4d" } },
  { what: "non-string host", value: { v: 1, host: 1, kind: "run", id: "run-1a2b3c4d" } },
  { what: "non-string kind", value: { v: 1, host: "openclaw", kind: ["run"], id: "run-1a2b3c4d" } },
  { what: "non-string id", value: { v: 1, host: "openclaw", kind: "run", id: 5 } },
];

describe("flair#1940 — the client citation does not drift from the server", () => {
  test("the citation constants, pair set and id grammar are identical", () => {
    expect(client.HOST_SOURCE_CITATION_FORMAT).toBe(serverCite.HOST_SOURCE_CITATION_FORMAT);
    expect(client.HOST_SOURCE_ID_DISPLAY_CHARS).toBe(serverCite.HOST_SOURCE_ID_DISPLAY_CHARS);
    expect(client.HOST_SOURCE_WITHHELD_CITATION).toBe(serverCite.HOST_SOURCE_WITHHELD_CITATION);
    expect(JSON.stringify(client.HOST_SOURCE_PAIRS)).toBe(JSON.stringify(serverHost.HOST_SOURCE_PAIRS));
    expect(client.HOST_SOURCE_ID_RE.source).toBe(serverHost.HOST_SOURCE_ID_RE.source);
    expect(client.HOST_SOURCE_ID_RE.flags).toBe(serverHost.HOST_SOURCE_ID_RE.flags);
  });

  test("each accepted pointer in the corpus renders identically on both sides", () => {
    for (const pointer of VALID) {
      const validated = serverHost.validateHostSource(pointer);
      expect(validated.ok, `server must accept ${JSON.stringify(pointer)}`).toBe(true);
      expect(client.formatHostSourceCitation(pointer), JSON.stringify(pointer)).toBe(
        serverCite.formatHostSourceCitation(pointer),
      );
    }
  });

  test("withheld, null and undefined render identically on both sides", () => {
    for (const value of ["withheld", client.HOST_SOURCE_WITHHELD_CITATION, null, undefined] as const) {
      expect(client.formatHostSourceCitation(value), String(value)).toBe(
        serverCite.formatHostSourceCitation(value),
      );
    }
  });

  test("values that are neither a pointer object nor the withheld forms render nothing on both sides", () => {
    for (const value of [
      "openclaw/run run-1a2b",
      "[via openclaw/run run-1a2b (unverified)]",
      "",
      "WITHHELD",
      0,
      1,
      true,
      false,
      [],
      ["withheld"],
    ] as const) {
      expect(client.formatHostSourceCitation(value as any), JSON.stringify(value)).toBeNull();
      expect(client.formatHostSourceCitation(value as any), JSON.stringify(value)).toBe(
        serverCite.formatHostSourceCitation(value as any),
      );
    }
  });

  test("fields the client does not check never reach the text", () => {
    const base = { v: 1 as const, host: "openclaw", kind: "run", id: "run-1a2b3c4d" };
    const withUrl = { ...base, url: "http://user:pw@bad.invalid/x" };
    const withExtraKey = { ...withUrl, note: "INJECTED-NOTE" };
    const expected = "[via openclaw/run run-1a2b (unverified)]";
    for (const value of [withUrl, withExtraKey]) {
      const rendered = client.formatHostSourceCitation(value as any);
      expect(rendered).toBe(expected);
      expect(rendered).not.toContain("bad.invalid");
      expect(rendered).not.toContain("INJECTED-NOTE");
    }
  });

  test("each refused pointer in the corpus renders nothing on the client", () => {
    for (const { what, value } of INVALID) {
      expect(serverHost.validateHostSource(value).ok, `server must refuse ${what}`).toBe(false);
      expect(client.formatHostSourceCitation(value as any), what).toBeNull();
      const id = value.id;
      if (typeof id === "string") {
        const rendered = client.formatHostSourceCitation(value as any) ?? "";
        expect(rendered, what).not.toContain(id);
      }
    }
  });
});
