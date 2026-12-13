/**
 * flair#3386: the source-checkout deploy and watchdog scripts are removed;
 * Flair is installed and upgraded from the published package.
 */
import { describe, test, expect } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const SCRIPTS = join(import.meta.dirname, "..", "..", "scripts");

describe("removed source-checkout deploy scripts", () => {
  test("scripts/ holds none of the removed deploy or watchdog files", () => {
    const present = readdirSync(SCRIPTS);
    expect(present.length).toBeGreaterThan(0);
    for (const name of ["deploy.sh", "harper-watchdog.sh", "ai.tpsdev.flair-watchdog.plist"])
      expect({ name, present: present.includes(name) }).toEqual({ name, present: false });
  });
});
