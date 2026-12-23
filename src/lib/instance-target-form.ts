/**
 * instance-target-form.ts — recognises a badly written target URL: a broken
 * http(s) prefix, a parsed hostname that is itself http or https, or a second ://.
 *
 * Each caller prints its own refusal and applies its own further rules; passing
 * the check here does not mean the target is accepted.
 */

export type InstanceTargetFault = "delimiter" | "scheme-host";

export const SCHEME_HOST_TARGET_MESSAGE =
  "Error: invalid --instance target. Pass http://host:port or https://host:port. Remote hosts require HTTPS. The hostname cannot be http or https. Remove any second ://.";

/** The mapping commands accept HTTPS only, so their message offers nothing else. */
export const MAPPING_TARGET_FORM_MESSAGE =
  "Error: invalid target in --instance or FLAIR_URL. Pass https://host:port. The hostname cannot be http or https. Remove any second ://.";

/** True for http or https, in any case, with any number of trailing dots. */
function isSchemeName(hostname: string): boolean {
  return /^https?\.*$/i.test(hostname);
}

/** The text to parse: a value without :// is read as https. */
function withScheme(input: string): string {
  return input.includes("://") ? input : `https://${input}`;
}

/**
 * The form check of `flair principal enable`, `disable` and `recheck`. After
 * trimming, in this order:
 * 1. "delimiter": a tab, CR or LF inside the value, or a value that starts with
 *    http or https and then :, / or \, but not with :// and a character other than
 *    whitespace, / or \.
 * 2. null: the value does not parse, is not http(s), or has no hostname. The caller
 *    reports it.
 * 3. "scheme-host": the hostname is http or https, or :// occurs after the scheme.
 */
export function instanceTargetFault(raw: string): InstanceTargetFault | null {
  const input = raw.trim();
  if (/[\t\r\n]/.test(input) || (/^https?[:/\\]/i.test(input) && !/^https?:\/\/[^/\\\s]/i.test(input))) {
    return "delimiter";
  }
  const target = URL.parse(withScheme(input));
  if (!target || !["http:", "https:"].includes(target.protocol) || !target.hostname) return null;
  // The offset counts from the start of the text. URL drops leading control
  // characters; with three or more of them the first :// is in the rest too.
  const afterScheme = withScheme(input).slice(target.protocol.length + 2);
  return isSchemeName(target.hostname) || afterScheme.includes("://") ? "scheme-host" : null;
}

/**
 * The form check of `flair principal link`, `unlink` and `links`: every fault above.
 * Also refused: a second :// in a value that does not parse or has another scheme,
 * and a hostname http or https under another scheme. The extra hostname
 * check parses the trimmed value without supplying a default scheme,
 * so `ftp:/https` has hostname `https`. The later mapping policy receives
 * the original value. `https://https:bad` is left to that policy.
 */
export function isMalformedMappingTarget(raw: string): boolean {
  const input = raw.trim();
  return (
    instanceTargetFault(input) !== null ||
    input.split("://").length > 2 ||
    isSchemeName(URL.parse(input)?.hostname ?? "")
  );
}
