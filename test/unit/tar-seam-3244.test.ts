// tar-seam-3244.test.ts — every tar read and create in src/ goes through the
// helpers in src/lib/tar-limits.ts (readTar, createTar).
//
// tar 8 caps decompression at 1000:1 unless `maxDecompressionRatio` is set, and
// reports a missing create input as a warning unless `strict` is set.
// The seam makes the cap and strictness unconditional.
//
// The source-level guard below parses a closed list of forms:
//   - static import of "tar"/"tar/*", allowed only when the whole clause is
//     type-only (`import type`, or no default binding, no namespace binding and
//     every named specifier marked `type`)
//   - static export from "tar"/"tar/*", allowed only when type-only
//   - import-equals `require("tar...")`
//   - side-effect `import "tar"`
//   - `import()`/`require()` with a string literal or no-substitution template
//     literal, after unwrapping as/type-assertion/parenthesized/non-null/
//     satisfies expressions
//   - a computed specifier fails closed, except the one exact DEFAULT_IMPORTER
//     arrow shape in src/bridges/runtime/load-plugin.ts
// Indirect loaders (createRequire, eval, new Function, a re-exported binding
// from another module) are not checked; production reads are covered by
// readTar's tests, not by this guard.
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import ts from "typescript";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { createTar, readTar, MAX_DECOMPRESSION_RATIO } from "../../src/lib/tar-limits";
import { extractSnapshotSafely } from "../../src/lib/safe-snapshot-extract";
import { createDataSnapshot } from "../../src/commands/upgrade";

const BLOCK = 512;

function octalField(n: number, len: number): string {
  return n.toString(8).padStart(len - 1, "0") + "\0";
}

function ustarHeader(name: string, size: number, type = "0"): Buffer {
  const h = Buffer.alloc(BLOCK, 0);
  h.write(name, 0, 100, "utf8");
  h.write(octalField(0o644, 8), 100);
  h.write(octalField(0, 8), 108);
  h.write(octalField(0, 8), 116);
  h.write(octalField(size, 12), 124);
  h.write(octalField(0, 12), 136);
  h.write("        ", 148);
  h.write(type, 156);
  h.write("ustar\0", 257);
  h.write("00", 263);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(octalField(sum, 8), 148);
  return h;
}

/** A gzip tar holding one 32 KiB zero-filled file: about 280:1 when inflated. */
function writeBomb(path: string): string {
  const body = Buffer.alloc(32 * 1024, 0);
  writeFileSync(
    path,
    gzipSync(Buffer.concat([ustarHeader("zeros.bin", body.length), body, Buffer.alloc(BLOCK * 2, 0)])),
  );
  return path;
}

function writeTextTarGz(path: string, name: string, text: string): string {
  const body = Buffer.from(text);
  writeFileSync(
    path,
    gzipSync(Buffer.concat([
      ustarHeader(name, body.length),
      body,
      Buffer.alloc((BLOCK - (body.length % BLOCK)) % BLOCK, 0),
      Buffer.alloc(BLOCK * 2, 0),
    ])),
  );
  return path;
}

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "flair-tar-seam-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("readTar — the cap applies to both passes", () => {
  test("list refuses a decompression bomb", async () => {
    const bomb = writeBomb(join(root, "bomb-list.tar.gz"));
    await expect(readTar({ mode: "list", file: bomb, onEntry: () => {} })).rejects.toThrow(/decompression ratio/i);
  });

  test("extract refuses the same bomb", async () => {
    const bomb = writeBomb(join(root, "bomb-extract.tar.gz"));
    const dest = join(root, "out");
    mkdirSync(dest);
    await expect(readTar({ mode: "extract", file: bomb, cwd: dest })).rejects.toThrow(/decompression ratio/i);
    expect(readdirSync(dest)).toEqual([]);
  });

  test("positive control: a legitimate archive lists and extracts", async () => {
    const file = writeTextTarGz(join(root, "ok.tar.gz"), "note.txt", "hello\n");
    const seen: string[] = [];
    await readTar({ mode: "list", file, onEntry: (e) => { seen.push(e.path); } });
    expect(seen).toEqual(["note.txt"]);
    const dest = join(root, "out");
    mkdirSync(dest);
    await readTar({ mode: "extract", file, cwd: dest });
    expect(readFileSync(join(dest, "note.txt"), "utf8")).toBe("hello\n");
  });

  test("the exported cap is 100", () => {
    expect(MAX_DECOMPRESSION_RATIO).toBe(100);
  });
});

describe("createTar — strict at the seam", () => {
  test("fails when a listed input is missing", async () => {
    const dir = join(root, "pack");
    mkdirSync(dir);
    writeFileSync(join(dir, "present.txt"), "here\n");
    const out = join(root, "pack.tar.gz");
    await expect(
      createTar({ gzip: true, cwd: dir, file: out, portable: true }, ["present.txt", "missing.txt"]),
    ).rejects.toThrow();
  });

  test("positive control: present inputs produce the archive", async () => {
    const dir = join(root, "pack");
    mkdirSync(dir);
    writeFileSync(join(dir, "present.txt"), "here\n");
    const out = join(root, "pack.tar.gz");
    await createTar({ gzip: true, cwd: dir, file: out, portable: true }, ["present.txt"]);
    expect(statSync(out).size).toBeGreaterThan(0);
  });
});

describe("a legitimate snapshot restores through the capped path", () => {
  test("a snapshot taken by createDataSnapshot extracts with extractSnapshotSafely", async () => {
    const dataDir = join(root, "data");
    mkdirSync(join(dataDir, "database", "flair"), { recursive: true });
    // A mostly-zero database file is the shape that makes a snapshot compress
    // well; the restore must still accept it. Mixed with ordinary text so the
    // archive stays inside the policy cap.
    writeFileSync(join(dataDir, "database", "flair", "zero.db"), Buffer.alloc(64 * 1024, 0));
    const lines: string[] = [];
    for (let i = 0; i < 4000; i++) lines.push(JSON.stringify({ id: `row-${i}`, n: i * 7 % 1009, text: `entry ${i} of the fixture` }));
    writeFileSync(join(dataDir, "database", "flair", "rows.jsonl"), lines.join("\n") + "\n");
    writeFileSync(join(dataDir, "config.yaml"), "yaml: true\n");

    const snap = await createDataSnapshot(dataDir, join(root, "snapshots"));
    const target = join(root, "restored");
    mkdirSync(target, { recursive: true, mode: 0o700 });
    await extractSnapshotSafely({ file: snap.path, targetDir: target });

    expect(readFileSync(join(target, "config.yaml"), "utf8")).toBe("yaml: true\n");
    expect(statSync(join(target, "database", "flair", "zero.db")).size).toBe(64 * 1024);
    expect(readFileSync(join(target, "database", "flair", "rows.jsonl"), "utf8")).toBe(lines.join("\n") + "\n");
  });
});

// ─── source-level seam: only tar-limits.ts loads tar ────────────────────────
describe("source seam: only tar-limits.ts loads tar", () => {
  const SRC = fileURLToPath(new URL("../../src", import.meta.url));
  const HELPER_REL = "src/lib/tar-limits.ts";

  function srcFiles(dir: string): string[] {
    const out: string[] = [];
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, ent.name);
      if (ent.isDirectory()) out.push(...srcFiles(p));
      else if (ent.isFile() && /\.(?:[cm]?[jt]s)$/.test(ent.name)) out.push(p);
    }
    return out;
  }

  const DEFAULT_IMPORTER_FILE = "src/bridges/runtime/load-plugin.ts";

  function isTarSpecifier(spec: string): boolean {
    return spec === "tar" || spec.startsWith("tar/");
  }

  function isTypeOnlyImport(decl: ts.ImportDeclaration): boolean {
    const clause = decl.importClause;
    if (!clause) return false; // side-effect-only import
    if (clause.isTypeOnly) return true;
    // A default binding is a value binding unless the whole clause is type-only.
    if (clause.name) return false;
    const named = clause.namedBindings;
    if (named && ts.isNamedImports(named)) {
      return named.elements.length > 0 && named.elements.every((e) => e.isTypeOnly);
    }
    return false; // namespace binding: a value binding
  }

  function isTypeOnlyExport(decl: ts.ExportDeclaration): boolean {
    if (decl.isTypeOnly) return true;
    const named = decl.exportClause;
    if (named && ts.isNamedExports(named)) {
      return named.elements.length > 0 && named.elements.every((e) => e.isTypeOnly);
    }
    return false;
  }

  function unwrapExpression(expr: ts.Expression): ts.Expression {
    let cur = expr;
    while (
      ts.isAsExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isParenthesizedExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isSatisfiesExpression(cur)
    ) {
      cur = cur.expression;
    }
    return cur;
  }

  /**
   * True only for the one allow-listed computed import: in
   * src/bridges/runtime/load-plugin.ts, an arrow function bound to
   * DEFAULT_IMPORTER whose single parameter is an identifier P and whose entire
   * body is one import(P) call with P as the bare identifier argument.
   */
  function isDefaultImporterShape(fileRel: string, call: ts.CallExpression): boolean {
    if (fileRel !== DEFAULT_IMPORTER_FILE) return false;
    if (call.expression.kind !== ts.SyntaxKind.ImportKeyword) return false;
    const arrow = call.parent;
    if (!arrow || !ts.isArrowFunction(arrow) || arrow.body !== call) return false;
    const decl = arrow.parent;
    if (!decl || !ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name)) return false;
    if (decl.name.text !== "DEFAULT_IMPORTER" || decl.initializer !== arrow) return false;
    if (arrow.parameters.length !== 1) return false;
    const param = arrow.parameters[0];
    if (!ts.isIdentifier(param.name)) return false;
    if (call.arguments.length !== 1) return false;
    const arg = call.arguments[0];
    return ts.isIdentifier(arg) && arg.text === param.name.text;
  }

  /**
   * Parse `text` and list every non-type-only tar load in it, as `file:line: what`.
   * The guard parses a closed list: static import/export of "tar"/"tar/*"
   * (allowed only when wholly type-only), import-equals require("tar..."),
   * side-effect import "tar", and import()/require() with a literal or wrapped
   * literal specifier. A computed specifier fails closed except the exact
   * DEFAULT_IMPORTER shape above. Indirect loaders are not checked.
   */
  function tarLoadsIn(fileRel: string, text: string): string[] {
    const sf = ts.createSourceFile(fileRel, text, ts.ScriptTarget.Latest, true);
    const out: string[] = [];
    const lineOf = (node: ts.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const isHelper = fileRel === HELPER_REL;

    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node)) {
        const spec = (node.moduleSpecifier as ts.StringLiteral).text;
        if (isTarSpecifier(spec) && !isHelper && !isTypeOnlyImport(node)) {
          out.push(`${fileRel}:${lineOf(node)}: value import from ${spec}`);
        }
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
        const spec = (node.moduleSpecifier as ts.StringLiteral).text;
        if (isTarSpecifier(spec) && !isHelper && !isTypeOnlyExport(node)) {
          out.push(`${fileRel}:${lineOf(node)}: re-export from ${spec}`);
        }
      } else if (ts.isImportEqualsDeclaration(node)) {
        const ref = node.moduleReference;
        if (ts.isExternalModuleReference(ref) && ref.expression && ts.isStringLiteral(ref.expression)) {
          const spec = ref.expression.text;
          if (isTarSpecifier(spec) && !isHelper) {
            out.push(`${fileRel}:${lineOf(node)}: import-equals require("${spec}")`);
          }
        }
      } else if (ts.isCallExpression(node)) {
        const isImportCall = node.expression.kind === ts.SyntaxKind.ImportKeyword;
        const isRequireCall = ts.isIdentifier(node.expression) && node.expression.text === "require";
        if (isImportCall || isRequireCall) {
          const label = isImportCall ? "import()" : "require()";
          const arg = node.arguments[0];
          const unwrapped = arg ? unwrapExpression(arg) : undefined;
          if (unwrapped && (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped))) {
            if (isTarSpecifier(unwrapped.text) && !isHelper) {
              out.push(`${fileRel}:${lineOf(node)}: ${label} of ${unwrapped.text}`);
            }
          } else if (arg && !isDefaultImporterShape(fileRel, node)) {
            out.push(`${fileRel}:${lineOf(node)}: ${label} with a computed specifier (fail closed)`);
          }
        }
      }
      ts.forEachChild(node, visit);
    };

    visit(sf);
    return out;
  }

  test("no src/ file but the helper imports, re-exports, requires or dynamically imports tar for values", () => {
    const files = srcFiles(SRC);
    expect(files.length).toBeGreaterThan(200);

    const violations: string[] = [];
    for (const file of files) {
      const rel = relative(fileURLToPath(new URL("../..", import.meta.url)), file);
      violations.push(...tarLoadsIn(rel, readFileSync(file, "utf8")));
    }

    expect(violations).toEqual([]);
  });

  test("closed form list: type-only imports pass; listed value and computed forms fail", () => {
    const accepted = [
      'import type { ReadEntry } from "tar";',
      'import { type ReadEntry } from "tar";',
      'import { type ReadEntry, type CreateOptions } from "tar";',
      'export type { ReadEntry } from "tar";',
      'export { type ReadEntry } from "tar";',
    ];
    for (const src of accepted) expect(tarLoadsIn("src/fixture.ts", src)).toEqual([]);

    const refused = [
      'import { list } from "tar";',
      'import list from "tar";',
      'import * as tar from "tar";',
      'import "tar";',
      'import { type ReadEntry, list } from "tar";',
      'import tar, { type ReadEntry } from "tar";',
      'import tar, * as t from "tar";',
      'export { list } from "tar";',
      'import x = require("tar");',
      'const a = await import("tar");',
      "const b = await import(`tar`);",
      'const c = require("tar/raw");',
      'import { list } from "tar/raw";',
      'const d = await import(("tar"));',
      'const e = await import("tar"!);',
    ];
    for (const src of refused) expect(tarLoadsIn("src/fixture.ts", src).length).toBeGreaterThan(0);

    // The DEFAULT_IMPORTER exception covers only its bare-identifier shape.
    const smuggled = [
      'const DEFAULT_IMPORTER = (spec: string): Promise<unknown> => import("tar" as string);',
      'const DEFAULT_IMPORTER = (spec: string) => { const a = import(spec); return import(spec); };',
      'const OTHER = (spec: string) => import(spec);',
    ];
    for (const src of smuggled) {
      expect(tarLoadsIn("src/bridges/runtime/load-plugin.ts", src).length).toBeGreaterThan(0);
    }

    // A computed specifier is refused and names where it is.
    const computed = tarLoadsIn("src/elsewhere.ts", 'const p = "tar";\nconst m = await import(p);');
    expect(computed).toHaveLength(1);
    expect(computed[0]).toStartWith("src/elsewhere.ts:2: import() with a computed specifier");

    // The known computed importer is matched by file and symbol, not line.
    const allowedImporter = [
      "// padding",
      "const DEFAULT_IMPORTER = (spec: string): Promise<unknown> => import(spec);",
    ].join("\n");
    expect(tarLoadsIn("src/bridges/runtime/load-plugin.ts", allowedImporter)).toEqual([]);
  });

  test("the helper's source text names maxDecompressionRatio, strict: true, tarList, tarExtract and tarCreate", () => {
    const text = readFileSync(join(SRC, "lib", "tar-limits.ts"), "utf8");
    expect(text).toContain("maxDecompressionRatio");
    expect(text).toContain("strict: true");
    expect(text).toContain("tarList");
    expect(text).toContain("tarExtract");
    expect(text).toContain("tarCreate");
  });
});
