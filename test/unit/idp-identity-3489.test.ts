// The shared rule for an IdP identity a write may record (flair#3489 slice
// 2c-ii): every phrase, the values at each limit, and what it accepts.
import { expect, test } from "bun:test";
import { idpIdentityProblem } from "../../src/lib/idp-identity.ts";

const CONTROLS = ["\u0000", "\u001f", "\u007f", "\u0080", "\u0085", "\u009f"];
const SPACES = [" ", "\u00a0", "\u2003", "\u2028", "\u3000", "\ufeff"];

test("each refused provider and subject has its phrase", () => {
  const cases: Array<[unknown, unknown, string]> = [
    [7, "octocat", "the IdP provider is not a string"],
    ["", "octocat", "the IdP provider is empty"],
    ["a".repeat(65), "octocat", "the IdP provider is longer than 64 characters"],
    ["mcp-oauth", "octocat", "the IdP provider is this instance's own, not an identity provider"],
    ["git:hub", "octocat", "the IdP provider contains a colon"],
    ["git\ud800hub", "octocat", "the IdP provider contains an unpaired surrogate"],
    ...SPACES.map((ch): [unknown, unknown, string] => [`git${ch}hub`, "octocat", "the IdP provider contains whitespace"]),
    ...CONTROLS.map((ch): [unknown, unknown, string] => [`git${ch}hub`, "octocat", "the IdP provider contains a control character"]),
    ["github", 7, "the IdP subject is not a string"],
    ["github", "", "the IdP subject is empty"],
    ["github", "a".repeat(256), "the IdP subject is longer than 255 characters"],
    ["github", "oct\udc00cat", "the IdP subject contains an unpaired surrogate"],
    ...CONTROLS.map((ch): [unknown, unknown, string] => ["github", `oct${ch}cat`, "the IdP subject contains a control character"]),
    ...SPACES.flatMap((ch): Array<[unknown, unknown, string]> => [
      ["github", `${ch}octocat`, "the IdP subject has leading or trailing whitespace"],
      ["github", `octocat${ch}`, "the IdP subject has leading or trailing whitespace"],
    ]),
  ];
  for (const [provider, subject, phrase] of cases) {
    expect(idpIdentityProblem(provider, subject), JSON.stringify([provider, subject])).toBe(phrase);
  }
});

test("accepts the longest values, upper case, and a colon, an inner space or a paired surrogate in the subject", () => {
  for (const [provider, subject] of [
    ["a".repeat(64), "a".repeat(255)], ["GitHub", "octocat"], ["github", "tenant:octo cat"], ["github", "oct\u{1f600}cat"],
  ]) {
    expect(idpIdentityProblem(provider, subject), JSON.stringify([provider, subject])).toBeNull();
  }
});
