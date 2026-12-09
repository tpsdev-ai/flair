/** Decode the base64 Ed25519 seed carried by a `flair export` file. */
export function decodeExportedPrivateKey(value: unknown): Uint8Array | undefined {
  if (value === undefined) return undefined;

  const invalid = (): never => {
    throw new Error("private key in export must be a base64-encoded 32-byte Ed25519 seed");
  };
  if (typeof value !== "string" || value.length === 0) return invalid();
  // Buffer's base64 decoder silently ignores non-alphabet characters and
  // accepts truncated input. Require the standard alphabet and canonical
  // padding before trusting the decoded length.
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) return invalid();

  const seed = Buffer.from(value, "base64");
  if (seed.length !== 32 || seed.toString("base64") !== value) return invalid();
  return new Uint8Array(seed);
}
