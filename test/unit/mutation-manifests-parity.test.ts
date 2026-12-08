import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const MANIFEST = JSON.parse(
  readFileSync(join(REPO_ROOT, "test", "mutations", "ephemeral-expiry.json"), "utf8"),
) as {
  version: number;
  entries: Array<{
    id: string;
    file: string;
    old: string;
    new: string;
    profile: string;
    suite: string;
    test: string;
    expect: string;
  }>;
};

const SUITE = "test/integration/feed-ephemeral-expiry-e2e.test.ts";

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe("pilot mutation manifest parity", () => {
  test("version and entry count match slice 1", () => {
    expect(MANIFEST.version).toBe(1);
    expect(MANIFEST.entries.map((entry) => entry.id)).toEqual([
      "agentseed-default-expiry",
      "federation-receiver-clock-expiry",
    ]);
  });

  test("AgentSeed entry keeps the pilot's replacement and test and checks the Received: failure text", () => {
    const entry = MANIFEST.entries[0];
    expect(entry).toMatchObject({
      file: "resources/AgentSeed.ts",
      old: "stampEphemeralExpiry(record);",
      new: ";",
      profile: "integration",
      suite: SUITE,
      test: "stored expiry updates AgentSeed ignores supplied expiry and stores a default for an ephemeral starter memory",
      expect: "Received: NaN",
    });
    const source = readFileSync(join(REPO_ROOT, entry.file), "utf8");
    expect(countOccurrences(source, entry.old)).toBe(1);
  });

  test("Federation entry keeps the pilot's replacement and test and checks the Received: failure text", () => {
    const entry = MANIFEST.entries[1];
    expect(entry).toMatchObject({
      file: "resources/Federation.ts",
      old: "stampEphemeralExpiry(incoming, local, { incoming: true })",
      new: "null",
      profile: "integration",
      suite: SUITE,
      test: "signed federation expiry signed receive stores receiver-clock expiry when the incoming row wins last-write-wins without expiry",
      expect: "Received: 1577836800000",
    });
    const source = readFileSync(join(REPO_ROOT, entry.file), "utf8");
    expect(countOccurrences(source, entry.old)).toBe(1);
  });

  test("both pilot tests exist in the suite", () => {
    const suite = readFileSync(join(REPO_ROOT, SUITE), "utf8");
    const titles: Record<string, string> = {
      "agentseed-default-expiry":
        "AgentSeed ignores supplied expiry and stores a default for an ephemeral starter memory",
      "federation-receiver-clock-expiry":
        "signed receive stores receiver-clock expiry when the incoming row wins last-write-wins without expiry",
    };
    for (const entry of MANIFEST.entries) {
      expect(suite).toContain(`test("${titles[entry.id]}"`);
    }
  });

  test("the old shell pilot is removed", () => {
    expect(existsSync(join(REPO_ROOT, "scripts", "ci", "ephemeral-expiry-mutations.sh"))).toBe(false);
  });
});
