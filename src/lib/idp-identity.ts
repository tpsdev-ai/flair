/**
 * idp-identity.ts — the shared rule for an IdP identity a write may record
 * (flair#3489 slice 2c-ii).
 *
 * Dependency-free, so the server writers (resources/) and the CLI share one
 * rule. It answers a short phrase that names the field and the reason, or
 * null when the pair may be recorded. The phrase never repeats the value.
 */

const MAX_PROVIDER_LENGTH = 64;
const MAX_SUBJECT_LENGTH = 255;

/** The provider name reserved for this instance's own OAuth surface. */
const RESERVED_PROVIDER = "mcp-oauth";

/** True for a single character that is whitespace. */
function isSpace(ch: string): boolean {
  return /\s/.test(ch);
}

/** True for a single character that is a control character: Unicode category Cc (C0, DEL and C1). */
function isControl(ch: string): boolean {
  return /\p{Cc}/u.test(ch);
}

/** True for a surrogate without its other half: storage replaces it, so the stored key would differ. */
function isUnpairedSurrogate(ch: string): boolean {
  return /\p{Cs}/u.test(ch);
}

/**
 * Why `provider` and `subject` may not be recorded as one IdP identity, or
 * null when they may. Length is `string.length`; no lower-case-only pattern
 * is applied.
 */
export function idpIdentityProblem(provider: unknown, subject: unknown): string | null {
  if (typeof provider !== "string") return "the IdP provider is not a string";
  if (provider.length === 0) return "the IdP provider is empty";
  if (provider.length > MAX_PROVIDER_LENGTH) return "the IdP provider is longer than 64 characters";
  if (provider === RESERVED_PROVIDER) return "the IdP provider is this instance's own, not an identity provider";
  for (const ch of provider) {
    if (ch === ":") return "the IdP provider contains a colon";
    if (isSpace(ch)) return "the IdP provider contains whitespace";
    if (isControl(ch)) return "the IdP provider contains a control character";
    if (isUnpairedSurrogate(ch)) return "the IdP provider contains an unpaired surrogate";
  }
  if (typeof subject !== "string") return "the IdP subject is not a string";
  if (subject.length === 0) return "the IdP subject is empty";
  if (subject.length > MAX_SUBJECT_LENGTH) return "the IdP subject is longer than 255 characters";
  for (const ch of subject) {
    if (isControl(ch)) return "the IdP subject contains a control character";
    if (isUnpairedSurrogate(ch)) return "the IdP subject contains an unpaired surrogate";
  }
  if (isSpace(subject[0]) || isSpace(subject[subject.length - 1])) {
    return "the IdP subject has leading or trailing whitespace";
  }
  return null;
}
