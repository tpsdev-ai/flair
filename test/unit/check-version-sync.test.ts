import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const SCRIPT = resolve(import.meta.dir, "../../scripts/check-version-sync.mjs");

const PACKAGE_JSONS = [
  "package.json",
  "packages/flair-client/package.json",
  "packages/flair-tool-descriptors/package.json",
  "packages/flair-mcp/package.json",
  "packages/openclaw-flair/package.json",
  "packages/pi-flair/package.json",
  "packages/n8n-nodes-flair/package.json",
  "packages/langgraph-flair/package.json",
  "packages/adk-flair-js/package.json",
  "packages/flair-bench/package.json",
];

describe("check-version-sync discovery", () => {
  test("reports a type-annotated version constant as a declaration", () => {
    const root = mkdtempSync(join(tmpdir(), "flair-version-sync-"));
    try {
      const version = "0.31.0";
      for (const rel of PACKAGE_JSONS) {
        const full = join(root, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, JSON.stringify({ name: "flair", version }));
      }
      mkdirSync(join(root, "packages/flair-bench/src"), { recursive: true });
      writeFileSync(
        join(root, "packages/flair-bench/src/version.ts"),
        `export const TOOL_VERSION = "${version}";\n`,
      );
      mkdirSync(join(root, "packages/adk-flair"), { recursive: true });
      writeFileSync(
        join(root, "packages/adk-flair/pyproject.toml"),
        `[project]\nname = "adk-flair"\nversion = "${version}"\n`,
      );

      mkdirSync(join(root, "src"), { recursive: true });
      writeFileSync(
        join(root, "src/const.ts"),
        `export const NAME_VERSION: string = "${version}";\n`,
      );

      let stderr = "";
      let exitCode = 0;
      try {
        execFileSync(process.execPath, [SCRIPT, "--root", root, version], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err: unknown) {
        const e = err as { status?: number; stderr?: string };
        exitCode = e.status ?? 1;
        stderr = e.stderr ?? "";
      }

      expect(exitCode).toBe(1);
      expect(stderr).toContain("src/const.ts");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
