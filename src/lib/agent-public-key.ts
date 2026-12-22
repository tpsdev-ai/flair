/**
 * agent-public-key.ts — the one decoder for a stored Ed25519 public key.
 *
 * A key row may hold the same 32 bytes as hex, standard base64 or base64url,
 * padded or not. `flair import`'s check after a duplicate-id answer and
 * `flair init`'s reusable-key check compare the bytes; comparing the text would
 * take the same key in another form for a different one (flair#3523).
 *
 * `src` cannot import `resources`, so this module restates the server's rule
 * (`importEd25519Key` in resources/ed25519-auth.ts, `b64ToArrayBuffer` in
 * resources/b64.ts): 64 hex digits first; otherwise `-` and `_` become `+` and
 * `/`, `==` is appended when the length modulo four is two and `=` when it is
 * three, and `atob` decodes the text. The result must be 32 bytes. The length
 * includes any whitespace `atob` would ignore, so padded base64 with one
 * embedded space decodes and with two or three it does not, here as there.
 */

const HEX_KEY = /^[0-9a-f]{64}$/i;
const KEY_BYTES = 32;

/** The 32 key bytes a stored value names, or null when it does not name a key. */
export function decodeAgentPublicKey(value: unknown): Uint8Array | null {
  if (typeof value !== "string") return null;
  if (HEX_KEY.test(value)) {
    const bytes = new Uint8Array(KEY_BYTES);
    for (let i = 0; i < KEY_BYTES; i++) bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
    return bytes;
  }
  let std = value.replace(/-/g, "+").replace(/_/g, "/");
  const remainder = std.length % 4;
  if (remainder === 2) std += "==";
  else if (remainder === 3) std += "=";
  let binary: string;
  try {
    binary = atob(std);
  } catch {
    return null;
  }
  if (binary.length !== KEY_BYTES) return null;
  const bytes = new Uint8Array(KEY_BYTES);
  for (let i = 0; i < KEY_BYTES; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Whether a stored value names exactly the bytes of `publicKey`. */
export function storedAgentKeyMatches(value: unknown, publicKey: Uint8Array): boolean {
  const stored = decodeAgentPublicKey(value);
  if (stored === null || stored.length !== publicKey.length) return false;
  for (let i = 0; i < stored.length; i++) if (stored[i] !== publicKey[i]) return false;
  return true;
}
