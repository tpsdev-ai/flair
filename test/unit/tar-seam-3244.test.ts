// tar-seam-3244.test.ts — every tar read and create in src/ goes through the
// helpers in src/lib/tar-limits.ts (readTar, createTar).
//
// tar 8 caps decompression at 1000:1 unless `maxDecompressionRatio` is set, and
// reports a missing create input as a warning unless `strict` is set.
// The seam makes the cap and strictness unconditional; the source-level test
// below fails if any src/ file other than the helper loads tar or a tar/ subpath for values.
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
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

  function lineOf(text: string, index: number): number {
    return text.slice(0, index).split("\n").length;
  }

  /** Every non-type-only reference to tar or a tar/ subpath in `text`. */
  function tarReferences(text: string): { index: number; what: string }[] {
    const hits: { index: number; what: string }[] = [];
    const spec = `["']tar(?:\\/[^"']*)?["']`;
    for (const m of text.matchAll(new RegExp(`\\bimport\\s+([^;]+?)\\s+from\\s+${spec}`, "g"))) {
      if (!/^type\b/.test(m[1].trim())) hits.push({ index: m.index!, what: "value import from tar" });
    }
    for (const m of text.matchAll(new RegExp(`\\bexport\\s+([^;]+?)\\s+from\\s+${spec}`, "g"))) {
      if (!/^type\b/.test(m[1].trim())) hits.push({ index: m.index!, what: "re-export from tar" });
    }
    for (const m of text.matchAll(new RegExp(`\\bimport\\s*\\(\\s*${spec}\\s*\\)`, "g"))) {
      hits.push({ index: m.index!, what: "dynamic import of tar" });
    }
    for (const m of text.matchAll(new RegExp(`\\brequire\\s*\\(\\s*${spec}\\s*\\)`, "g"))) {
      hits.push({ index: m.index!, what: "require of tar" });
    }
    return hits;
  }

  test("no src/ file but the helper imports, re-exports or loads tar or a tar/ subpath", () => {
    const files = srcFiles(SRC);
    expect(files.length).toBeGreaterThan(200);

    const violations: string[] = [];
    for (const file of files) {
      const rel = relative(fileURLToPath(new URL("../..", import.meta.url)), file);
      if (rel === HELPER_REL) continue;
      const text = readFileSync(file, "utf8");
      for (const hit of tarReferences(text)) {
        violations.push(`${rel}:${lineOf(text, hit.index)}: ${hit.what}`);
      }
    }

    expect(violations).toEqual([]);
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
