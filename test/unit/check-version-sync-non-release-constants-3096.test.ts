import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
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
const NODE_BIN = process.env.NODE || "node";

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
  // Use pathToFileURL to produce a valid file:// URL for cross-platform ESM import on Windows, Linux, and macOS
  const checkerImport = pathToFileURL(CHECKER_PATH).href;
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
    test("built-in non-release version constants list ships empty", () => {
      expect(NON_RELEASE_VERSION_CONSTANTS).toEqual([]);
    });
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
          reason: "Server-capability minimum, not a release declaration",
        },
      ];
      expect(declaresVersion("src/rem/restore.ts", text, REAL_VERSION, allowlist)).toBe(false);
    });

    test("declaresVersion returns true when identifier is not listed", () => {
      const text = `export const UNLISTED_VERSION_CONSTANT = "${REAL_VERSION}";`;
      const allowlist = [
        {
          file: "src/rem/restore.ts",
          identifier: "CANDIDATE_LIST_MIN_SERVER_VERSION",
          reason: "Server-capability minimum, not a release declaration",
        },
      ];
      expect(declaresVersion("src/rem/restore.ts", text, REAL_VERSION, allowlist)).toBe(true);
    });

    test("declaresVersion returns false when version does not match expected", () => {
      const text = 'export const UNLISTED_VERSION_CONSTANT = "0.99.99";';
      expect(declaresVersion("src/rem/restore.ts", text, REAL_VERSION, [])).toBe(false);
    });

    test("declaresVersion flags unlisted declaration even if another declaration in same file is listed", () => {
      const text = [
        `export const CANDIDATE_LIST_MIN_SERVER_VERSION = "${REAL_VERSION}";`,
        `export const UNLISTED_CAPABILITY_VERSION = "${REAL_VERSION}";`,
      ].join("\n");

      const allowlist = [
        {
          file: "src/rem/restore.ts",
          identifier: "CANDIDATE_LIST_MIN_SERVER_VERSION",
          reason: "Documented capability minimum",
        },
      ];
      expect(declaresVersion("src/rem/restore.ts", text, REAL_VERSION, allowlist)).toBe(true);
    });

    test("one entry exempts at most one matching declaration; a second declaration in same file fails", () => {
      const text = [
        `export const CANDIDATE_LIST_MIN_SERVER_VERSION = "${REAL_VERSION}";`,
        `export const CANDIDATE_LIST_MIN_SERVER_VERSION = "${REAL_VERSION}";`,
      ].join("\n");

      const allowlist = [
        {
          file: "src/rem/restore.ts",
          identifier: "CANDIDATE_LIST_MIN_SERVER_VERSION",
          reason: "Only covers one declaration site",
        },
      ];
      expect(declaresVersion("src/rem/restore.ts", text, REAL_VERSION, allowlist)).toBe(true);
    });

    test("exemption does not apply to the same identifier in a different file", () => {
      const text = `export const CANDIDATE_LIST_MIN_SERVER_VERSION = "${REAL_VERSION}";`;
      const allowlist = [
        {
          file: "src/rem/restore.ts",
          identifier: "CANDIDATE_LIST_MIN_SERVER_VERSION",
          reason: "Only covers src/rem/restore.ts",
        },
      ];
      expect(declaresVersion("src/other/file.ts", text, REAL_VERSION, allowlist)).toBe(true);
    });

    test("exemption does not apply to an identifier that only contains the listed name", () => {
      const text = `export const CANDIDATE_LIST_MIN_SERVER_VERSION_EXTRA = "${REAL_VERSION}";`;
      const allowlist = [
        {
          file: "src/rem/restore.ts",
          identifier: "CANDIDATE_LIST_MIN_SERVER_VERSION",
          reason: "Documented capability minimum",
        },
      ];
      expect(declaresVersion("src/rem/restore.ts", text, REAL_VERSION, allowlist)).toBe(true);
    });

    test("finds a type-annotated constant and captures its name and version", () => {
      const found = (text: string) => [...text.matchAll(VERSION_DECLARATION)].map((m) => [m[1], m[2]]);
      expect(found(`export const NAME_VERSION: string = "${REAL_VERSION}";`)).toEqual([["NAME_VERSION", REAL_VERSION]]);
      expect(found(`let NAME_VERSION: string | undefined = "${REAL_VERSION}";`)).toEqual([["NAME_VERSION", REAL_VERSION]]);
    });

    test("a later = on the same line neither replaces a declared version nor creates one", () => {
      const found = (text: string) => [...text.matchAll(VERSION_DECLARATION)].map((m) => [m[1], m[2]]);
      expect(found(`{"version":"${REAL_VERSION}","engines":{"node":">=0.0.1"}}`)).toEqual([["version", REAL_VERSION]]);
      expect(found(`function f(oldVersion: string, MIN_VERSION = "${REAL_VERSION}") {}`)).toEqual([["MIN_VERSION", REAL_VERSION]]);
      expect(found(`{"minHostVersion": ">=${REAL_VERSION}"}`)).toEqual([]);
      expect(found(`requires Flair version: >= ${REAL_VERSION}`)).toEqual([]);
    });
  });

  describe("Staleness guard in verify()", () => {
    test("staleness agrees with discovery when the entry appears in a comment", () => {
      const { root, cleanup } = setupScratchTree();
      try {
        mkdirSync(join(root, "src", "rem"), { recursive: true });
        writeFileSync(
          join(root, "src", "rem", "restore.ts"),
          `// export const CANDIDATE_LIST_MIN_SERVER_VERSION = "${REAL_VERSION}";\n`,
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
        expect(r.status, `verify should use discovery's comment match. Output: ${out}`).toBe(0);
        expect(out).toContain("consistent across");
      } finally {
        cleanup();
      }
    });

    test("staleness agrees with discovery when the entry appears in a fixture string", () => {
      const { root, cleanup } = setupScratchTree();
      try {
        mkdirSync(join(root, "src", "rem"), { recursive: true });
        writeFileSync(
          join(root, "src", "rem", "restore.ts"),
          `export const testFixture = 'export const CANDIDATE_LIST_MIN_SERVER_VERSION = "${REAL_VERSION}";';\n`,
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
        expect(r.status, `verify should use discovery's fixture-string match. Output: ${out}`).toBe(0);
        expect(out).toContain("consistent across");
      } finally {
        cleanup();
      }
    });

    test("staleness fails when the entry's file type is not supported for non-release constants", () => {
      const { root, cleanup } = setupScratchTree();
      try {
        mkdirSync(join(root, "src", "rem"), { recursive: true });
        writeFileSync(
          join(root, "src", "rem", "restore.md"),
          `# Documentation\nexport const CANDIDATE_LIST_MIN_SERVER_VERSION = "${REAL_VERSION}";\n`,
        );

        const allowlist = [
          {
            file: "src/rem/restore.md",
            identifier: "CANDIDATE_LIST_MIN_SERVER_VERSION",
            reason: "Documentation notes",
          },
        ];

        const r = runVerify(root, REAL_VERSION, allowlist);
        const out = `${r.stdout}${r.stderr}`;
        expect(r.status, `verify should fail on an unsupported file type. Output: ${out}`).not.toBe(0);
        expect(out).toContain(
          'non-release constant "CANDIDATE_LIST_MIN_SERVER_VERSION" in src/rem/restore.md: unsupported file type ".md" for non-release version constants',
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
          `stale non-release constant: discovery found no ${REAL_VERSION} declaration for "CANDIDATE_LIST_MIN_SERVER_VERSION" in src/rem/restore.ts`,
        );
      } finally {
        cleanup();
      }
    });

    test("staleness passes when discovery finds the identifier at the expected version", () => {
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
        expect(r.status, `verify should exit 0 when discovery finds the declaration. Output: ${out}`).toBe(0);
        expect(out).toContain("consistent across");
      } finally {
        cleanup();
      }
    });

    test("staleness fails when the entry file is outside discovery's file list", () => {
      const { root, cleanup } = setupScratchTree();
      const outsideFile = join(dirname(root), basename(root) + "-outside.ts");
      try {
        writeFileSync(
          outsideFile,
          'export const CANDIDATE_LIST_MIN_SERVER_VERSION = "' + REAL_VERSION + '";\n',
        );

        const relativeFile = "../" + basename(outsideFile);
        const allowlist = [
          {
            file: relativeFile,
            identifier: "CANDIDATE_LIST_MIN_SERVER_VERSION",
            reason: "Readable file outside the discovery root",
          },
        ];

        const r = runVerify(root, REAL_VERSION, allowlist);
        const out = String(r.stdout ?? "") + String(r.stderr ?? "");
        expect(r.status, "verify should fail on an entry outside discovery's file list. Output: " + out).not.toBe(0);
        expect(out).toContain(
          'non-release constant "CANDIDATE_LIST_MIN_SERVER_VERSION" in ' + relativeFile + " is not in discovery's file list",
        );
      } finally {
        rmSync(outsideFile, { force: true });
        cleanup();
      }
    });

    test("staleness fails when the declaration was removed", () => {
      const { root, cleanup } = setupScratchTree();
      try {
        mkdirSync(join(root, "src", "rem"), { recursive: true });
        writeFileSync(join(root, "src", "rem", "restore.ts"), "export const supported = true;\n");

        const allowlist = [
          {
            file: "src/rem/restore.ts",
            identifier: "CANDIDATE_LIST_MIN_SERVER_VERSION",
            reason: "Removed capability minimum",
          },
        ];

        const r = runVerify(root, REAL_VERSION, allowlist);
        const out = `${r.stdout}${r.stderr}`;
        expect(r.status, `verify should fail after the declaration is removed. Output: ${out}`).not.toBe(0);
        expect(out).toContain(
          `stale non-release constant: discovery found no ${REAL_VERSION} declaration for "CANDIDATE_LIST_MIN_SERVER_VERSION" in src/rem/restore.ts`,
        );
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

    test("an entry in a file excluded from discovery is stale", () => {
      const { root, cleanup } = setupScratchTree();
      try {
        mkdirSync(join(root, "test"), { recursive: true });
        writeFileSync(
          join(root, "test", "fixture.ts"),
          `export const CANDIDATE_LIST_MIN_SERVER_VERSION = "${REAL_VERSION}";\n`,
        );

        const allowlist = [
          {
            file: "test/fixture.ts",
            identifier: "CANDIDATE_LIST_MIN_SERVER_VERSION",
            reason: "Test fixture",
          },
        ];

        const r = runVerify(root, REAL_VERSION, allowlist);
        const out = `${r.stdout}${r.stderr}`;
        expect(r.status, `verify should fail when discovery skips the file. Output: ${out}`).not.toBe(0);
        expect(out).toContain(
          'non-release constant "CANDIDATE_LIST_MIN_SERVER_VERSION" in test/fixture.ts is excluded from discovery',
        );
      } finally {
        cleanup();
      }
    });

    test("staleness agrees with discovery for a regex literal", () => {
      const { root, cleanup } = setupScratchTree();
      try {
        mkdirSync(join(root, "src", "rem"), { recursive: true });
        writeFileSync(
          join(root, "src", "rem", "restore.ts"),
          `const matcher = /CANDIDATE_LIST_MIN_SERVER_VERSION = ${REAL_VERSION}/;\n`,
        );

        const allowlist = [
          {
            file: "src/rem/restore.ts",
            identifier: "CANDIDATE_LIST_MIN_SERVER_VERSION",
            reason: "Scanner agreement fixture",
          },
        ];

        const r = runVerify(root, REAL_VERSION, allowlist);
        const out = `${r.stdout}${r.stderr}`;
        expect(r.status, `verify should use discovery's regex-literal match. Output: ${out}`).toBe(0);
        expect(out).toContain("consistent across");
      } finally {
        cleanup();
      }
    });

    test("staleness agrees with discovery for a quoted object key", () => {
      const { root, cleanup } = setupScratchTree();
      try {
        mkdirSync(join(root, "src", "rem"), { recursive: true });
        writeFileSync(
          join(root, "src", "rem", "restore.ts"),
          `const capabilities = { "CANDIDATE_LIST_MIN_SERVER_VERSION": "${REAL_VERSION}" };\n`,
        );

        const allowlist = [
          {
            file: "src/rem/restore.ts",
            identifier: "CANDIDATE_LIST_MIN_SERVER_VERSION",
            reason: "Scanner agreement fixture",
          },
        ];

        const r = runVerify(root, REAL_VERSION, allowlist);
        const out = `${r.stdout}${r.stderr}`;
        expect(r.status, `verify should use discovery's object-key match. Output: ${out}`).toBe(0);
        expect(out).toContain("consistent across");
      } finally {
        cleanup();
      }
    });

    test("staleness agrees with discovery for a quote-bearing regex before a fixture string", () => {
      const { root, cleanup } = setupScratchTree();
      try {
        mkdirSync(join(root, "src", "rem"), { recursive: true });
        writeFileSync(
          join(root, "src", "rem", "restore.ts"),
          [
            `const strip = (value) => value.replace(/'/g, "");`,
            `const fixture = 'const CANDIDATE_LIST_MIN_SERVER_VERSION = "${REAL_VERSION}";';`,
          ].join("\n"),
        );

        const allowlist = [
          {
            file: "src/rem/restore.ts",
            identifier: "CANDIDATE_LIST_MIN_SERVER_VERSION",
            reason: "Scanner agreement fixture",
          },
        ];

        const r = runVerify(root, REAL_VERSION, allowlist);
        const out = `${r.stdout}${r.stderr}`;
        expect(r.status, `verify should use discovery's quote-bearing-regex match. Output: ${out}`).toBe(0);
        expect(out).toContain("consistent across");
      } finally {
        cleanup();
      }
    });

    test("staleness agrees with discovery for nested template interpolation", () => {
      const { root, cleanup } = setupScratchTree();
      try {
        mkdirSync(join(root, "src", "rem"), { recursive: true });
        writeFileSync(
          join(root, "src", "rem", "restore.ts"),
          'const fixture = `value: ${condition ? `CANDIDATE_LIST_MIN_SERVER_VERSION = "' + REAL_VERSION + '"` : "none"}`;\n',
        );

        const allowlist = [
          {
            file: "src/rem/restore.ts",
            identifier: "CANDIDATE_LIST_MIN_SERVER_VERSION",
            reason: "Scanner agreement fixture",
          },
        ];

        const r = runVerify(root, REAL_VERSION, allowlist);
        const out = `${r.stdout}${r.stderr}`;
        expect(r.status, `verify should use discovery's template-interpolation match. Output: ${out}`).toBe(0);
        expect(out).toContain("consistent across");
      } finally {
        cleanup();
      }
    });

    test("staleness agrees with discovery for a ternary", () => {
      const { root, cleanup } = setupScratchTree();
      try {
        mkdirSync(join(root, "src", "rem"), { recursive: true });
        writeFileSync(
          join(root, "src", "rem", "restore.ts"),
          `const candidate = enabled ? CANDIDATE_LIST_MIN_SERVER_VERSION : "${REAL_VERSION}";\n`,
        );

        const allowlist = [
          {
            file: "src/rem/restore.ts",
            identifier: "CANDIDATE_LIST_MIN_SERVER_VERSION",
            reason: "Scanner agreement fixture",
          },
        ];

        const r = runVerify(root, REAL_VERSION, allowlist);
        const out = `${r.stdout}${r.stderr}`;
        expect(r.status, `verify should use discovery's ternary match. Output: ${out}`).toBe(0);
        expect(out).toContain("consistent across");
      } finally {
        cleanup();
      }
    });
  });

  describe("CLI and Import behavior", () => {
    test("importing the module with an invalid root does not run verify()", () => {
      const checkerImport = pathToFileURL(CHECKER_PATH).href;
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

    test("CLI runs cleanly against a scratch tree with built-in NON_RELEASE_VERSION_CONSTANTS and no override", () => {
      const { root, cleanup } = setupScratchTree();
      try {
        mkdirSync(join(root, "src", "rem"), { recursive: true });
        writeFileSync(
          join(root, "src", "rem", "restore.ts"),
          `export const CANDIDATE_LIST_MIN_SERVER_VERSION = "${REAL_VERSION}";\n`,
        );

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

        // Run the scratch copy of the checker script with the seeded built-in constant, using standard target version and --root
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

    test("CLI runs cleanly under real Node runtime against scratch tree with built-in constant", () => {
      const { root, cleanup } = setupScratchTree();
      try {
        mkdirSync(join(root, "src", "rem"), { recursive: true });
        writeFileSync(
          join(root, "src", "rem", "restore.ts"),
          `export const CANDIDATE_LIST_MIN_SERVER_VERSION = "${REAL_VERSION}";\n`,
        );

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

        // Run with real Node binary as scripts/release.sh does
        const r = spawnSync(
          NODE_BIN,
          [scratchChecker, REAL_VERSION, "--root", root],
          { encoding: "utf8", env: TEST_ENV },
        );

        const out = `${r.stdout}${r.stderr}`;
        expect(r.status, `Node CLI should exit 0 with built-in constant. Output: ${out}`).toBe(0);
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

    test("CLI under real Node reports off-inventory declaration even if VERSION_SYNC_NON_RELEASE_CONSTANTS is set in env", () => {
      const { root, cleanup } = setupScratchTree();
      try {
        mkdirSync(join(root, "src", "rem"), { recursive: true });
        writeFileSync(
          join(root, "src", "rem", "restore.ts"),
          `export const UNLISTED_CAPABILITY_VERSION = "${REAL_VERSION}";\n`,
        );

        const r = spawnSync(
          NODE_BIN,
          [CHECKER_PATH, REAL_VERSION, "--root", root],
          {
            encoding: "utf8",
            env: {
              ...TEST_ENV,
              VERSION_SYNC_NON_RELEASE_CONSTANTS: JSON.stringify([
                {
                  file: "src/rem/restore.ts",
                  identifier: "UNLISTED_CAPABILITY_VERSION",
                  reason: "Attempted env override",
                },
              ]),
            },
          },
        );

        const out = `${r.stdout}${r.stderr}`;
        expect(r.status, `Node CLI should fail and ignore env override. Output: ${out}`).not.toBe(0);
        expect(out).toContain(`these files declare version ${REAL_VERSION} but the release script does not bump them:`);
        expect(out).toContain("src/rem/restore.ts");
      } finally {
        cleanup();
      }
    });

    test("CLI executed via symlink resolves realpath and still reports unlisted declaration", () => {
      const { root, cleanup } = setupScratchTree();
      try {
        mkdirSync(join(root, "src", "rem"), { recursive: true });
        writeFileSync(
          join(root, "src", "rem", "restore.ts"),
          `export const UNLISTED_CAPABILITY_VERSION = "${REAL_VERSION}";\n`,
        );

        const symlinkPath = join(root, "symlink-check-version-sync.mjs");
        try {
          symlinkSync(CHECKER_PATH, symlinkPath, "file");
        } catch (error) {
          // Some platforms prohibit symlink creation for unprivileged users.
          const code = (error as NodeJS.ErrnoException).code;
          if (code && ["EPERM", "EACCES", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(code)) {
            return;
          }
          throw error;
        }

        const r = spawnSync(
          NODE_BIN,
          [symlinkPath, REAL_VERSION, "--root", root],
          { encoding: "utf8", env: TEST_ENV },
        );

        const out = `${r.stdout}${r.stderr}`;
        expect(r.status, `Symlinked CLI should execute verify() and fail on unlisted constant. Output: ${out}`).not.toBe(0);
        expect(out).toContain(`these files declare version ${REAL_VERSION} but the release script does not bump them:`);
        expect(out).toContain("src/rem/restore.ts");
      } finally {
        cleanup();
      }
    });

    test("CLI reports an off-inventory constant with a type annotation", () => {
      const { root, cleanup } = setupScratchTree();
      try {
        mkdirSync(join(root, "src"), { recursive: true });
        writeFileSync(join(root, "src", "const.ts"), `export const NAME_VERSION: string = "${REAL_VERSION}";\n`);

        const r = spawnSync(
          process.execPath,
          [CHECKER_PATH, REAL_VERSION, "--root", root],
          { encoding: "utf8", env: TEST_ENV, timeout: 20_000 },
        );

        const out = `${r.stdout}${r.stderr}`;
        expect(r.status, `CLI should fail on the annotated constant. Output: ${out}`).toBe(1);
        expect(out).toContain(`these files declare version ${REAL_VERSION} but the release script does not bump them:`);
        expect(out).toContain("src/const.ts");
      } finally {
        cleanup();
      }
    });
  });
});
