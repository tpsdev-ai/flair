/**
 * recall-provenance.test.ts — flair#1940 slice 3b.
 *
 * Unit cases for the client's author attribution renderer. The host-source
 * citation half is covered by test/unit/
 * flair-client-host-source-citation-drift.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { formatAuthorAttribution } from "../src/recall-provenance.js";

describe("flair#1940 — formatAuthorAttribution", () => {
  test("the reader's own memory has no attribution", () => {
    expect(formatAuthorAttribution("agent-a", "agent-a")).toBeNull();
  });

  test("a teammate is attributed by id", () => {
    expect(formatAuthorAttribution("agent-b", "agent-a")).toBe("[via agent-b]");
  });

  test("an absent author has no attribution", () => {
    expect(formatAuthorAttribution(undefined, "agent-a")).toBeNull();
    expect(formatAuthorAttribution(null, "agent-a")).toBeNull();
  });

  test("a teammate whose id fails the rule renders the fixed marker", () => {
    for (const author of ["agent b", "agent\u202Eb", "x".repeat(65), "", 1.5]) {
      expect(formatAuthorAttribution(author, "agent-a"), String(author)).toBe("[via another agent]");
    }
  });
});
