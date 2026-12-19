import { describe, expect, test } from "bun:test";
import {
  enableMcp,
  issuerOriginRefusal,
  showIssuerOrigin,
} from "../../src/lib/mcp-enable.ts";

/** Each marker is distinct so a leak names its own part of the value. */
const MARKER = "https://u:SECRETUSER@flair.example.com/SECRETPATH?q=SECRETQ#SECRETF";
const MARKERS = ["SECRETUSER", "SECRETPATH", "SECRETQ", "SECRETF"];

describe("showIssuerOrigin", () => {
  test("shows scheme, host and port only", () => {
    expect(showIssuerOrigin(MARKER)).toBe("https://flair.example.com");
    expect(showIssuerOrigin("https://host-a.example.com:8443/")).toBe("https://host-a.example.com:8443");
  });

  test("shows a custom scheme with its host", () => {
    expect(showIssuerOrigin("custom://host/SECRETPATH?q=SECRETQ#SECRETF")).toBe("custom://host");
  });

  test("uses the placeholder for an unparseable value", () => {
    expect(showIssuerOrigin("not a url")).toBe("<unparseable value>");
    expect(showIssuerOrigin(undefined)).toBe("<unparseable value>");
  });
});

describe("issuerOriginRefusal names userinfo, path, query and fragment without showing them", () => {
  const cases = [
    ["https://u:SECRETUSER@flair.example.com", "userinfo"],
    ["https://flair.example.com/SECRETPATH", "a path"],
    ["https://flair.example.com?q=SECRETQ", "a query"],
    ["https://flair.example.com#SECRETF", "a fragment"],
    ["ftp://flair.example.com", "a non-http(s) scheme"],
  ] as const;

  test.each(cases)("%s", (issuer, part) => {
    const message = issuerOriginRefusal(issuer);
    expect(message).not.toBeNull();
    expect(message).toContain(part);
    expect(message).toContain("set it to the instance's public origin");
    expect(message).toContain("Nothing was changed.");
    expect(message).not.toContain("SECRET");
  });

  test("names every invalid part of one value", () => {
    const message = issuerOriginRefusal(MARKER) ?? "";
    for (const marker of MARKERS) expect(message).not.toContain(marker);
    expect(message).toContain("with userinfo, a path, a query and a fragment");
  });

  test("unparseable value gets the placeholder and names neither userinfo nor a query", () => {
    const message = issuerOriginRefusal("not a url") ?? "";
    expect(message).toContain("got <unparseable value>");
    expect(message).not.toContain("userinfo");
    expect(message).not.toContain("a query");
  });

  test.each([
    "https://flair.example.com:443",
    "https://FLAIR.example.com",
    "https://flair.example.com/?",
    "https://flair.example.com/#",
  ])("%s: a value refused only for its spelling says so", (issuer) => {
    const message = issuerOriginRefusal(issuer) ?? "";
    expect(message).toContain("got a value spelled differently from its origin https://flair.example.com");
    expect(message).toContain("Nothing was changed.");
  });

  test("keeps accepting a plain origin", () => {
    expect(issuerOriginRefusal("https://flair.example.com")).toBeNull();
    expect(issuerOriginRefusal("https://flair.example.com/")).toBeNull();
  });
});

describe("enable omits userinfo, path, query and fragment of a refused issuer", () => {
  test("steps and refused.message", async () => {
    const result = await enableMcp({
      instance: "https://host-a.example.com",
      issuer: MARKER,
      adminUser: "admin",
      adminPass: "fixture",
      dryRun: true,
    });
    expect(result.ok).toBe(false);
    expect(result.refused?.message).toBe(issuerOriginRefusal(MARKER) as string);
    const printed = JSON.stringify({ steps: result.steps, refused: result.refused });
    for (const marker of MARKERS) expect(printed).not.toContain(marker);
    expect(result.steps.at(-1)?.detail).toContain("with userinfo, a path, a query and a fragment");
  });
});
