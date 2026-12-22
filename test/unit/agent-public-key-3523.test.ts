/**
 * agent-public-key-3523.test.ts — the one decoder a stored key is read with.
 *
 * Every row goes through both `decodeAgentPublicKey` and the server's
 * `importEd25519Key`: the two must agree on every accepted or refused form.
 * The key's standard base64 contains `+`, so the base64url rows exercise the
 * alphabet change rather than passing unchanged.
 */
import { describe, expect, test } from "bun:test";
import nacl from "tweetnacl";
import { decodeAgentPublicKey, storedAgentKeyMatches } from "../../src/lib/agent-public-key.ts";
import { importEd25519Key } from "../../resources/ed25519-auth.ts";

/** 32 bytes whose base64 starts with `+`, so the alphabet rows mean something. */
const KEY = new Uint8Array(32).fill(0xfb);

const std = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

async function serverAccepts(value: string): Promise<boolean> {
  try {
    await importEd25519Key(value);
    return true;
  } catch {
    return false;
  }
}

describe("decodeAgentPublicKey agrees with the server's importEd25519Key", () => {
  expect(std(KEY)).toContain("+");
  const rows: Array<[string, string]> = [
    ["base64url", url(KEY)],
    ["padded base64url", url(KEY) + "="],
    ["standard base64", std(KEY)],
    ["standard base64 without padding", std(KEY).replace(/=+$/, "")],
    ["hex lower case", hex(KEY)],
    ["hex upper case", hex(KEY).toUpperCase()],
    ["31 bytes", std(KEY.slice(0, 31))],
    ["33 bytes", std(new Uint8Array(33).fill(0xfb))],
    ["63 hex digits", hex(KEY).slice(1)],
    ["an invalid character", std(KEY).slice(0, 4) + "!" + std(KEY).slice(5)],
    ["a wrong pad", std(KEY) + "="],
    ["an empty string", ""],
    // The pad is chosen from the length with the spaces, before atob drops them.
    ["one embedded space", std(KEY).slice(0, 8) + " " + std(KEY).slice(8)],
    ["two embedded spaces", std(KEY).slice(0, 8) + "  " + std(KEY).slice(8)],
    ["three embedded spaces", std(KEY).slice(0, 8) + "   " + std(KEY).slice(8)],
  ];
  for (const [name, value] of rows) {
    test(name, async () => {
      const decoded = decodeAgentPublicKey(value);
      const accepted = await serverAccepts(value);
      expect(decoded !== null, `${name}: decoder`).toBe(accepted);
      if (accepted) expect(decoded).toEqual(KEY);
    });
  }

  test("non-strings decode to null", async () => {
    for (const value of [null, undefined, 0, 123, {}, [], true]) {
      expect(decodeAgentPublicKey(value)).toBeNull();
    }
  });

  test("a stored key that differs in any one byte does not match", () => {
    for (let i = 0; i < 32; i++) {
      const other = Uint8Array.from(KEY);
      other[i] ^= 1;
      for (const form of [url, std, hex]) expect(storedAgentKeyMatches(form(other), KEY), `byte ${i}`).toBe(false);
    }
  });

  test("storedAgentKeyMatches compares bytes, not text", () => {
    expect(storedAgentKeyMatches(url(KEY), KEY)).toBe(true);
    expect(storedAgentKeyMatches(std(KEY), KEY)).toBe(true);
    expect(storedAgentKeyMatches(hex(KEY), KEY)).toBe(true);
    expect(storedAgentKeyMatches(std(new Uint8Array(32).fill(0xfc)), KEY)).toBe(false);
    expect(storedAgentKeyMatches("not a key", KEY)).toBe(false);
    expect(storedAgentKeyMatches(null, KEY)).toBe(false);
  });
});

/** A seed whose public key's standard base64 contains `+` or `/`. */
export function seedWithUrlAlphabet(): Uint8Array {
  for (let i = 0; i < 1000; i++) {
    const seed = new Uint8Array(32).fill(0);
    seed[0] = i & 0xff;
    seed[1] = (i >> 8) & 0xff;
    const encoded = std(nacl.sign.keyPair.fromSeed(seed).publicKey);
    if (encoded.includes("+") || encoded.includes("/")) return seed;
  }
  throw new Error("no seed found");
}
