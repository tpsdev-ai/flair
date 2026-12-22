/**
 * instance-target-form.ts — recognises two ways a target URL is badly written:
 * a broken scheme delimiter, and a scheme name standing where the host belongs.
 *
 * `flair principal enable`, `disable` and `recheck` use instanceTargetFault
 * (resolveAdminDestination); `link`, `unlink` and `links` use isMalformedMappingTarget
 * (refuseMalformedMappingTarget). Each caller prints its own refusal and applies its
 * own further rules; passing the check here does not mean the target is accepted.
 */

export type InstanceTargetFault = "delimiter" | "scheme-host";

export const SCHEME_HOST_TARGET_MESSAGE =
  "Error: invalid --instance target. Pass http://host:port or https://host:port. Remote hosts require HTTPS. The hostname cannot be http or https. Remove any second ://.";

/** The mapping commands accept HTTPS only, so their message offers nothing else. */
export const MAPPING_TARGET_FORM_MESSAGE =
  "Error: invalid target in --instance or FLAIR_URL. Pass https://host:port. The hostname cannot be http or https. Remove any second ://.";

/**
 * Classify a raw --instance value.
 *
 * Returns "delimiter" for a broken scheme delimiter. In a URL that parses with an
 * http(s) protocol and a hostname, returns "scheme-host" for a hostname that is
 * itself http or https and for a second :// anywhere after the first. Returns null
 * otherwise: for a well-formed target, and also for unparseable input, another
 * protocol or an empty hostname, even with a second ://, which the caller reports.
 */
export function instanceTargetFault(raw: string): InstanceTargetFault | null {
  const input = raw.trim();
  // A broken scheme delimiter must not turn the scheme into the host.
  if (/[\t\r\n]/.test(input) || (/^https?[:/\\]/i.test(input) && !/^https?:\/\/[^/\\\s]/i.test(input))) {
    return "delimiter";
  }
  const targetText = input.includes("://") ? input : `https://${input}`;
  let target: URL;
  try {
    target = new URL(targetText);
  } catch {
    return null;
  }
  if (!(["http:", "https:"].includes(target.protocol) && target.hostname)) {
    return null;
  }
  // Stacked scheme prefixes can turn the second scheme into the host.
  const afterScheme = targetText.slice(target.protocol.length + 2);
  const hostname = target.hostname.toLowerCase().replace(/\.$/, "");
  if (["http", "https"].includes(hostname) || afterScheme.includes("://")) {
    return "scheme-host";
  }
  return null;
}

/**
 * The mapping commands' form check: every fault above, and a second :// in a value
 * that does not parse or has another protocol.
 */
export function isMalformedMappingTarget(raw: string): boolean {
  return instanceTargetFault(raw) !== null || raw.split("://").length > 2;
}
