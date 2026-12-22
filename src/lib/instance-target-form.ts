/**
 * instance-target-form.ts — recognises a badly written target URL: a broken
 * scheme delimiter, a hostname that is itself http or https, or a second ://.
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

/** Parse a target, reading a value without :// as https. Null if it does not parse. */
function parseTarget(input: string): URL | null {
  try {
    return new URL(input.includes("://") ? input : `https://${input}`);
  } catch {
    return null;
  }
}

/**
 * The form check of `flair principal enable`, `disable` and `recheck`, in this order:
 * 1. "delimiter": the trimmed value contains a tab or line break, or starts like an
 *    http(s) URL but does not continue with :// and a host.
 * 2. null: it does not parse, is not http(s), or has no hostname. The caller reports it.
 * 3. "scheme-host": the hostname is http or https, or a second :// follows.
 */
export function instanceTargetFault(raw: string): InstanceTargetFault | null {
  const input = raw.trim();
  if (/[\t\r\n]/.test(input) || (/^https?[:/\\]/i.test(input) && !/^https?:\/\/[^/\\\s]/i.test(input))) {
    return "delimiter";
  }
  const target = parseTarget(input);
  if (!target || !["http:", "https:"].includes(target.protocol) || !target.hostname) return null;
  return isSchemeName(target.hostname) || hasSecondDelimiter(input) ? "scheme-host" : null;
}

function hasSecondDelimiter(input: string): boolean {
  return input.split("://").length > 2;
}

/**
 * The form check of `flair principal link`, `unlink` and `links`: every fault above,
 * and the two "scheme-host" rules also for a value step 2 leaves to the caller.
 */
export function isMalformedMappingTarget(raw: string): boolean {
  const input = raw.trim();
  return instanceTargetFault(input) !== null || hasSecondDelimiter(input) || isSchemeName(parseTarget(input)?.hostname ?? "");
}
