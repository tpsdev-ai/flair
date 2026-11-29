import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  declaresVersion,
  NON_RELEASE_VERSION_CONSTANTS,
  VERSION_DECLARATION,
} from "../../scripts/check-version-sync.mjs";

function scratchDir(): string {
  const dir = join(
    tmpdir(),
    `flair-check-version-sync-3096-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(dir, { recursive: true });
  return dir;
}

const REAL_ROOT = resolve(import.meta.dir, "../..");
const CHECKER_PATH = join(REAL_ROOT, "scripts", "check-version-sync.mjs");
const REAL_VERSION = JSON.parse(readFileSync(join(REAL_ROOT, "package.json"), "utf8")).version;

function getTestEnv(): NodeJS.ProcessEnv {
  if (process.platform !== "win32") {
    return process.env;
  }
  try {
    const probe = spawnSync("python3", ["--version"], { encoding: "utf8" });
    if (probe.status === 0 && !String(probe.stderr ?? "").includes("WindowsApps")) {
      return process.env;
    }
  } catch {}

  const wherePython = spawnSync("where.exe", ["python"], { encoding: "utf8" });
  const lines = String(wherePython.stdout ?? "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const realPython = lines.find((p) => !p.includes("WindowsApps"));
  if (realPython) {
    const shimDir = join(tmpdir(), "flair-python3-shim");
    mkdirSync(shimDir, { recursive: true });
    const targetExe = join(shimDir, "python3.exe");
    if (!existsSync(targetExe)) {
      copyFileSync(realPython, targetExe);
    }
    return {
      ...process.env,
      PATH: `${shimDir};${process.env.PATH ?? ""}`,
    };
  }
  return process.env;
}

const TEST_ENV = getTestEnv();

function setupScratchTree(): { root: string; cleanup: () => void } {
  const root = scratchDir();
  // Read inventory from real checker
  const listed = spawnSync(process.execPath, [CHECKER_PATH, "--list"], {
    cwd: REAL_ROOT,
    encoding: "utf8",
    env: TEST_ENV,
  });
  expect(listed.status).toBe(0);
  const inventory = String(listed.stdout ?? "")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);

  for (const rel of inventory) {
    const dest = join(root, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(join(REAL_ROOT, rel)));
  }

  // Also copy pyproject helper needed by the checker
  mkdirSync(join(root, "scripts", "ci"), { recursive: true });
  writeFileSync(
    join(root, "scripts", "ci", "pyproject-version.mjs"),
    readFileSync(join(REAL_ROOT, "scripts", "ci", "pyproject-version.mjs")),
  );

  return {
    root,
    cleanup: () => {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {}
    },
  };
}

function runVerify(root: string, expected: string, allowlist?: unknown[]) {
  // Normalize path with forward slashes for cross-platform ESM import
  const checkerImport = CHECKER_PATH.replace(/\\/g, "/");
  const code = [
    `import { verify } from "${checkerImport}";`,
    `verify(${JSON.stringify(expected)}${allowlist !== undefined ? `, ${JSON.stringify(allowlist)}` : ""});`,
  ].join("\n");

  return spawnSync(
    process.execPath,
    ["--input-type=module", "-e", code],
    {
      cwd: REAL_ROOT,
      encoding: "utf8",
      env: { ...TEST_ENV, VERSION_SYNC_ROOT: root },
    },
  );
}

describe("check-version-sync: non-release version constants (#3096)", () => {
  describe("VERSION_DECLARATION and declaresVersion", () => {
    test("captures identifier and version in regex groups", () => {
      const text = `export const CANDIDATE_LIST_MIN_SERVER_VERSION = "${REAL_VERSION}";`;
      const matches = [...text.matchAll(VERSION_DECLARATION)];
      expect(matches.length).toBe(1);
      expect(matches[0][1]).toBe("CANDIDATE_LIST_MIN_SERVER_VERSION");
      expect(matches[0][2]).toBe(REAL_VERSION);
    });

    test("declaresVersion returns false when identifier is listed in nonReleaseConstants", () => {
      const text = `export const CANDIDATE_LIST_MIN_SERVER_VERSION = "${REAL_VERSION}";`;
      const allowlist = [
        {
          file: "src/rem/restore.ts",
          identifier: "CANDIDATE_LIST_MIN_SERVER_VERSION",
          reason: "Server-capability minimum, not a package version",
        },
      ];
      const hasDeclaration = declaresVersion("src/rem/restore.ts", text, REAL_VERSION, allowlist);
      expect(hasDeclaration).toBe(false);
    });

    test("declaresVersion returns true when identifier is not listed", () => {
      const text = `export const CANDIDATE_LIST_MIN_SERVER_VERSION = "${REAL_VERSION}";`;
      const hasDeclaration = declaresVersion("src/rem/restore.ts", text, REAL_VERSION, []);
      expect(hasDeclaration).toBe(true);
    });

    test("declaresVersion returns false when version does not match expected", () => {
      const text = 'export const CANDIDATE_LIST_MIN_SERVER_VERSION = "0.0.1";';
      const hasDeclaration = declaresVersion("src/rem/restore.ts", text, REAL_VERSION, []);
      expect(hasDeclaration).toBe(false);
    });

    test("declaresVersion flags unlisted declaration even if another declaration in same file is listed", () => {
      const text = [
        `export const CANDIDATE_LIST_MIN_SERVER_VERSION = "${REAL_VERSION}";`,
        `export const UNKNOWN_VERSION = "${REAL_VERSION}";`,
      ].join("\n");
      const allowlist = [
        {
          file: "src/rem/restore.ts",
          identifier: "CANDIDATE_LIST_MIN_SERVER_VERSION",
          reason: "Server-capability minimum",
        },
      ];
      const hasDeclaration = declaresVersion("src/rem/restore.ts", text, REAL_VERSION, allowlist);
      expect(hasDeclaration).toBe(true);
    });

    // Item 2: One entry exempts one declaration
    test("one entry exempts at most one matching declaration; a second declaration in same file fails", () => {
      const text = [
        `export const CANDIDATE_LIST_MIN_SERVER_VERSION = "${REAL_VERSION}";`,
        `export const CANDIDATE_LIST_MIN_SERVER_VERSION = "${REAL_VERSION}";`,
      ].join("\n");
      const allowlist = [
        {
          file: "src/rem/restore.ts",
          identifier: "CANDIDATE_LIST_MIN_SERVER_VERSION",
          reason: "Server-capability minimum",
        },
      ];
      // First is exempted, but second matching declaration is flagged
      const hasDeclaration = declaresVersion("src/rem/restore.ts", text, REAL_VERSION, allowlist);
      expect(hasDeclaration).toBe(true);
    });

    test("exemption does not apply to the same identifier in a different file", () => {
      const text = `export const CANDIDATE_LIST_MIN_SERVER_VERSION = "${REAL_VERSION}";`;
      const allowlist = [
        {
          file: "src/rem/restore.ts",
          identifier: "CANDIDATE_LIST_MIN_SERVER_VERSION",
          reason: "Server-capability minimum",
        },
      ];
      const hasDeclaration = declaresVersion("src/other/file.ts", text, REAL_VERSION, allowlist);
      expect(hasDeclaration).toBe(true);
    });

    test("exemption does not apply to an identifier that only contains the listed name", () => {
      const text = `export const MY_CANDIDATE_LIST_MIN_SERVER_VERSION = "${REAL_VERSION}";`;
      const allowlist = [
        {
          file: "src/rem/restore.ts",
          identifier: "CANDIDATE_LIST_MIN_SERVER_VERSION",
          reason: "Server-capability minimum",
        },
      ];
      const hasDeclaration = declaresVersion("src/rem/restore.ts", text, REAL_VERSION, allowlist);
      expect(hasDeclaration).toBe(true);
    });
  });

  describe("Staleness guard in verify()", () => {
    // Item 1: Staleness means a live declaration (not just substring/comment/string/longer identifier)
    test("staleness fails when declaration is removed but name remains in a comment", () => {
      const { root, cleanup } = setupScratchTree();
      try {
        mkdirSync(join(root, "src", "rem"), { recursive: true });
        writeFileSync(
          join(root, "src", "rem", "restore.ts"),
          '// CANDIDATE_LIST_MIN_SERVER_VERSION is no longer declared here\n',
        );

        const allowlist = [
          {
            file: "src/rem/restore.ts",
            identifier: "CANDIDATE_LIST_MIN_SERVER_VERSION",
            reason: "Server-capability minimum",
          },
        ];

        const r = runVerify(root, REAL_VERSION, allowlist);
        const out = `${r.stdout}${r.stderr}`;
        expect(r.status, `verify should fail on stale comment-only entry. Output: ${out}`).not.toBe(0);
        expect(out).toContain(
          'stale non-release constant: "CANDIDATE_LIST_MIN_SERVER_VERSION" was not found in src/rem/restore.ts',
        );
      } finally {
        cleanup();
      }
    });

    test("staleness fails when declaration is removed but name remains in a string", () => {
      const { root, cleanup } = setupScratchTree();
      try {
        mkdirSync(join(root, "src", "rem"), { recursive: true });
        writeFileSync(
          join(root, "src", "rem", "restore.ts"),
          'const msg = "CANDIDATE_LIST_MIN_SERVER_VERSION";\n',
        );

        const allowlist = [
          {
            file: "src/rem/restore.ts",
            identifier: "CANDIDATE_LIST_MIN_SERVER_VERSION",
            reason: "Server-capability minimum",
          },
        ];

        const r = runVerify(root, REAL_VERSION, allowlist);
        const out = `${r.stdout}${r.stderr}`;
        expect(r.status, `verify should fail on stale string-only entry. Output: ${out}`).not.toBe(0);
        expect(out).toContain(
          'stale non-release constant: "CANDIDATE_LIST_MIN_SERVER_VERSION" was not found in src/rem/restore.ts',
        );
      } finally {
        cleanup();
      }
    });

    test("staleness fails when only a longer identifier containing the name remains", () => {
      const { root, cleanup } = setupScratchTree();
      try {
        mkdirSync(join(root, "src", "rem"), { recursive: true });
        writeFileSync(
          join(root, "src", "rem", "restore.ts"),
          `export const CANDIDATE_LIST_MIN_SERVER_VERSION_LONGER = "${REAL_VERSION}";\n`,
        );

        const allowlist = [
          {
            file: "src/rem/restore.ts",
            identifier: "CANDIDATE_LIST_MIN_SERVER_VERSION",
            reason: "Server-capability minimum",
          },
        ];

        const r = runVerify(root, REAL_VERSION, allowlist);
        const out = `${r.stdout}${r.stderr}`;
        expect(r.status, `verify should fail on longer identifier. Output: ${out}`).not.toBe(0);
        expect(out).toContain(
          'stale non-release constant: "CANDIDATE_LIST_MIN_SERVER_VERSION" was not found in src/rem/restore.ts',
        );
      } finally {
        cleanup();
      }
    });

    test("staleness passes when a live declaration of the exact identifier exists", () => {
      const { root, cleanup } = setupScratchTree();
      try {
        mkdirSync(join(root, "src", "rem"), { recursive: true });
        writeFileSync(
          join(root, "src", "rem", "restore.ts"),
          `export const CANDIDATE_LIST_MIN_SERVER_VERSION = "${REAL_VERSION}";\n`,
        );

        const allowlist = [
          {
            file: "src/rem/restore.ts",
            identifier: "CANDIDATE_LIST_MIN_SERVER_VERSION",
            reason: "Server-capability minimum",
          },
        ];

        const r = runVerify(root, REAL_VERSION, allowlist);
        const out = `${r.stdout}${r.stderr}`;
        expect(r.status, `verify should exit 0 on live declaration. Output: ${out}`).toBe(0);
        expect(out).toContain("consistent across");
      } finally {
        cleanup();
      }
    });

    test("a stale entry whose file does not exist fails verify()", () => {
      const { root, cleanup } = setupScratchTree();
      try {
        const allowlist = [
          {
            file: "src/rem/nonexistent.ts",
            identifier: "SOME_MIN_SERVER_VERSION",
            reason: "Nonexistent file check",
          },
        ];

        const r = runVerify(root, REAL_VERSION, allowlist);
        const out = `${r.stdout}${r.stderr}`;
        expect(r.status, `verify should fail on nonexistent file. Output: ${out}`).not.toBe(0);
        expect(out).toContain(
          'non-release constant "SOME_MIN_SERVER_VERSION" in src/rem/nonexistent.ts could not be read or does not exist',
        );
      } finally {
        cleanup();
      }
    });
  });

  describe("CLI and Import behavior", () => {
    // Item 4: Import test showing verify() does not run on import
    test("importing the module with an invalid root does not run verify()", () => {
      const checkerImport = CHECKER_PATH.replace(/\\/g, "/");
      const r = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `process.env.VERSION_SYNC_ROOT = "/nonexistent/invalid/root/path"; await import("${checkerImport}"); console.log("IMPORT_OK");`,
        ],
        { cwd: REAL_ROOT, encoding: "utf8", env: TEST_ENV },
      );
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("IMPORT_OK");
    });

    // Item 4: Test what the CLI actually ships (against scratch tree whose built-in NON_RELEASE_VERSION_CONSTANTS has an entry, no override)
    test("CLI runs cleanly against a scratch tree with built-in NON_RELEASE_VERSION_CONSTANTS and no override", () => {
      const { root, cleanup } = setupScratchTree();
      try {
        // Materialize a non-release constant in scratch tree
        mkdirSync(join(root, "src", "rem"), { recursive: true });
        writeFileSync(
          join(root, "src", "rem", "restore.ts"),
          `export const CANDIDATE_LIST_MIN_SERVER_VERSION = "${REAL_VERSION}";\n`,
        );

        // Copy check-version-sync.mjs into the scratch tree with an entry in NON_RELEASE_VERSION_CONSTANTS
        mkdirSync(join(root, "scripts"), { recursive: true });
        const originalCheckerCode = readFileSync(CHECKER_PATH, "utf8");
        const entryDefinition = JSON.stringify({
          file: "src/rem/restore.ts",
          identifier: "CANDIDATE_LIST_MIN_SERVER_VERSION",
          reason: "Server-capability minimum, not a release declaration",
        });
        const modifiedCheckerCode = originalCheckerCode.replace(
          "export const NON_RELEASE_VERSION_CONSTANTS = [];",
          `export const NON_RELEASE_VERSION_CONSTANTS = [${entryDefinition}];`,
        );
        const scratchChecker = join(root, "scripts", "check-version-sync.mjs");
        writeFileSync(scratchChecker, modifiedCheckerCode);

        // Run the shipped CLI with no overrides, just standard target version and --root
        const r = spawnSync(
          process.execPath,
          [scratchChecker, REAL_VERSION, "--root", root],
          { encoding: "utf8", env: TEST_ENV },
        );

        const out = `${r.stdout}${r.stderr}`;
        expect(r.status, `CLI should exit 0 with built-in constant. Output: ${out}`).toBe(0);
        expect(out).toContain("consistent across");
        expect(out).not.toContain("these files declare version");
      } finally {
        cleanup();
      }
    });

    test("CLI fails when an off-inventory file declares expected version without a built-in entry", () => {
      const { root, cleanup } = setupScratchTree();
      try {
        mkdirSync(join(root, "src", "rem"), { recursive: true });
        writeFileSync(
          join(root, "src", "rem", "restore.ts"),
          `export const UNLISTED_CAPABILITY_VERSION = "${REAL_VERSION}";\n`,
        );

        const r = spawnSync(
          process.execPath,
          [CHECKER_PATH, REAL_VERSION, "--root", root],
          { encoding: "utf8", env: TEST_ENV },
        );

        const out = `${r.stdout}${r.stderr}`;
        expect(r.status, `CLI should fail on unlisted constant. Output: ${out}`).not.toBe(0);
        expect(out).toContain(`these files declare version ${REAL_VERSION} but the release script does not bump them:`);
        expect(out).toContain("src/rem/restore.ts");
      } finally {
        cleanup();
      }
    });
  });
});
