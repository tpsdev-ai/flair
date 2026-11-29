import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureCliBuild } from "../helpers/build-cli-once.js";

const root = join(import.meta.dir, "../..");
const checkScript = join(root, "scripts", "release-cli-version-check.sh");
const shim = join(root, "dist", "cli-shim.cjs");
const packageVersion: string = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
const fixtures: string[] = [];

// The shim is the published bin entry; build it once for the unit lane.
beforeAll(() => {
  ensureCliBuild();
}, 120_000);

afterEach(() => {
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "flair-release-version-check-"));
  fixtures.push(dir);
  return dir;
}

function stubCli(body: string): string {
  const path = join(fixture(), "cli-stub.sh");
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

function run(expected: string, cli: string) {
  return spawnSync("bash", [checkScript, expected, cli], { encoding: "utf8", timeout: 20_000 });
}

describe("release CLI version smoke check", () => {
  test("passes when the CLI prints the expected version and exits 0", () => {
    const result = run("1.2.3", stubCli('echo "1.2.3"'));
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("✓ Built CLI reports v1.2.3");
  });

  test("passes when the matching version is printed with surrounding whitespace", () => {
    const result = run("1.2.3", stubCli('printf "  1.2.3 \\n\\n"'));
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("✓ Built CLI reports v1.2.3");
  });

  test("fails when the CLI exits 0 printing only whitespace", () => {
    const result = run("1.2.3", stubCli('printf "  \\n\\t\\n"'));
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("printed no version");
  });

  test("passes against the real built CLI shim at the package version", () => {
    const result = spawnSync("bash", [checkScript, packageVersion, "node", shim], {
      encoding: "utf8",
      timeout: 30_000,
      env: {
        ...process.env,
        FLAIR_TEST_ALLOW_BUN_HARPER: "run the release CLI version check against the real built shim",
      },
    });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(`✓ Built CLI reports v${packageVersion}`);
  });

  test("fails when the CLI prints a different version", () => {
    const result = run("1.2.3", stubCli('echo "1.2.4"'));
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("expected");
    expect(result.stdout).toContain("1.2.4");
  });

  test("fails when the CLI exits 0 with no output", () => {
    const result = run("1.2.3", stubCli("exit 0"));
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("printed no version");
  });

  test("fails when the CLI exits nonzero with no output", () => {
    const result = run("1.2.3", stubCli("exit 3"));
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("exited 3");
  });

  test("fails when the CLI prints the matching version but exits nonzero", () => {
    const result = run("1.2.3", stubCli('echo "1.2.3"\nexit 3'));
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("exited 3");
    expect(result.stdout).not.toContain("✓ Built CLI reports");
  });

  test("release.sh calls the check script with the release version", () => {
    const release = readFileSync(join(root, "scripts", "release.sh"), "utf8");
    expect(release).toContain(
      '"$ROOT/scripts/release-cli-version-check.sh" "$VERSION" node "$ROOT/dist/cli-shim.cjs"',
    );
  });
});
