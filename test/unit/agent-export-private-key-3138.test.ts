import { generateKeyPairSync } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { decodeEd25519SeedBytes, decodeExportedPrivateKey } from "../../src/lib/agent-export-private-key.js";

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

  test("normalizes raw 32-byte seed, base64 seed, and PKCS8 PEM Ed25519 key files to the 32-byte seed", () => {
    const seed = Buffer.from(Array.from({ length: 32 }, (_, index) => 0x80 + index));
    expect(decodeEd25519SeedBytes(seed, "raw.key")).toEqual(seed);
    expect(decodeEd25519SeedBytes(Buffer.from(`${seed.toString("base64")}\n`), "b64.key")).toEqual(seed);

    const { privateKey } = generateKeyPairSync("ed25519");
    const pkcs8Der = privateKey.export({ format: "der", type: "pkcs8" });
    const pem = privateKey.export({ format: "pem", type: "pkcs8" });
    const expectedSeed = pkcs8Der.subarray(pkcs8Der.length - 32);
    expect(decodeEd25519SeedBytes(Buffer.from(pkcs8Der.toString("base64")), "der-b64.key")).toEqual(expectedSeed);
    expect(decodeEd25519SeedBytes(Buffer.from(pem), "pem.key")).toEqual(expectedSeed);
  });

  test("rejects non-Ed25519 or corrupt key files", () => {
    expect(() => decodeEd25519SeedBytes(Buffer.from("not-a-key"), "bad.key")).toThrow();
    const { privateKey: rsaKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const rsaPem = rsaKey.export({ format: "pem", type: "pkcs8" });
    expect(() => decodeEd25519SeedBytes(Buffer.from(rsaPem), "rsa.key")).toThrow(
      "signing key rsa.key is not an Ed25519 private key",
    );
  });
});
