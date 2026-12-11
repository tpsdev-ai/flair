import { describe, expect, test } from "bun:test";
import { decodeExportedPrivateKey } from "../../src/lib/agent-export-private-key.js";

describe("flair#3138 — exported Ed25519 private keys are validated before import", () => {
  test("decodes a canonical base64 32-byte seed", () => {
    const seed = Uint8Array.from({ length: 32 }, (_, index) => index);
    expect(decodeExportedPrivateKey(Buffer.from(seed).toString("base64"))).toEqual(seed);
  });

  test("allows an export with no private key", () => {
    expect(decodeExportedPrivateKey(undefined)).toBeUndefined();
  });

  test.each([
    ["empty", ""],
    ["wrong type", 123],
    ["invalid alphabet", "***="],
    ["31-byte seed", Buffer.alloc(31).toString("base64")],
    ["33-byte seed", Buffer.alloc(33).toString("base64")],
    ["non-canonical padding bits", `${"A".repeat(42)}B=`],
  ])("refuses a %s before it can be written", (_label, value) => {
    expect(() => decodeExportedPrivateKey(value)).toThrow(
      "private key in export must be a base64-encoded 32-byte Ed25519 seed",
    );
  });
});
