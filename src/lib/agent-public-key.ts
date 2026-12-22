/**
 * agent-public-key.ts — the one decoder for a stored Ed25519 public key.
 *
 * A key row may hold the same 32 bytes as 64 hex digits, standard base64 or
 * base64url, padded or not. The server accepts exactly those forms
 * (`importEd25519Key` in resources/ed25519-auth.ts, with `b64ToArrayBuffer` in
 * resources/b64.ts); a command that compares a stored key with one it derived
 * must accept the same set, or an existing agent stored in another form looks
 * like a different key (flair#3523).
 *
 * `src` cannot import `resources`, so this module states the server's rule
 * again: the hex shape first, else the base64url alphabet mapped to standard
 * base64, right-padded to a multiple of four, decoded with `atob`. Unlike
 * `Buffer.from(value, "base64")`, atob refuses characters outside the alphabet
 * and a wrong pad, so this decoder refuses them too.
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
