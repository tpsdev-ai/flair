/**
 * instance-target-form.ts — recognises two ways a target URL is badly written:
 * a broken scheme delimiter, and a scheme name standing where the host belongs.
 *
 * Used by `flair principal enable`, `disable` and `recheck` (resolveAdminDestination)
 * and by `link`, `unlink` and `links` (mappingTarget). Each caller prints its own
 * refusal and applies its own further rules; null here does not mean the target is
 * accepted.
 */

export type InstanceTargetFault = "delimiter" | "scheme-host";

export const SCHEME_HOST_TARGET_MESSAGE =
  "Error: invalid --instance target. Pass http://host:port or https://host:port. Remote hosts require HTTPS. The hostname cannot be http or https. Remove any second ://.";

/**
 * Classify a raw --instance value.
 *
 * Returns "delimiter" for a broken scheme delimiter, "scheme-host" for a stacked
 * scheme prefix or a hostname that is itself http or https, and null when the
 * caller reports the problem itself (unparseable input, a non-http(s) protocol,
 * or an empty hostname).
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
