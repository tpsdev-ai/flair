import { describe, it, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commitAllowlistHistory } from "../helpers/audit-npm-install-fixture.ts";

describe("the npm-install fixture commits without the developer's git config (#3229)", () => {
  it("commits when the parent global config signs with a program that always fails", () => {
    const root = mkdtempSync(join(tmpdir(), "flair-fixture-gpg-"));
    const previous = process.env.GIT_CONFIG_GLOBAL;
    try {
      mkdirSync(join(root, ".github"), { recursive: true });
      writeFileSync(join(root, ".github/audit-allowlist.json"), JSON.stringify({ policy: {}, entries: [] }));
      const config = join(root, "hostile.gitconfig");
      writeFileSync(config, "[commit]\n\tgpgSign = true\n[gpg]\n\tprogram = /bin/false\n");
      process.env.GIT_CONFIG_GLOBAL = config;
      expect(() => commitAllowlistHistory(root, "2026-12-02T12:00:00Z")).not.toThrow();
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = previous;
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
