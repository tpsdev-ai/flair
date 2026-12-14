import { createPrivateKey } from "node:crypto";

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** Decode any Ed25519 key file format accepted for signing into its raw 32-byte seed. */
export function decodeEd25519SeedBytes(raw: Uint8Array, keyPath: string): Buffer {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  let privKey: ReturnType<typeof createPrivateKey>;
  let seed: Buffer | undefined;

  if (buf.length === 32) {
    seed = buf;
    privKey = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, buf]), format: "der", type: "pkcs8" });
  } else {
    const decoded = Buffer.from(buf.toString("utf-8").trim(), "base64");
    if (decoded.length === 32) {
      seed = decoded;
      privKey = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, decoded]), format: "der", type: "pkcs8" });
    } else {
      try {
        privKey = createPrivateKey({ key: decoded, format: "der", type: "pkcs8" });
      } catch {
        privKey = createPrivateKey(buf);
      }
    }
  }

  if (privKey.asymmetricKeyType !== "ed25519") {
    throw new Error(`signing key ${keyPath} is not an Ed25519 private key`);
  }

  if (seed) return seed;
  const der = privKey.export({ format: "der", type: "pkcs8" });
  return Buffer.from(der.subarray(der.length - 32));
}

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
