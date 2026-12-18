/**
 * flair#3405 slice G3 — the search-trace deletion script.
 *
 * Tests run the script through the CLI for refusal and deletion cases, and
 * call `deleteSearchTrace` with hooks for the grace and post-delete races.
 * The journal-content case seeds the trace with the real writer
 * (`resources/search-trace.ts`) and asserts that no query text, qh, id or key
 * byte reaches the journal.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DELETION_JOURNAL,
  deleteSearchTrace,
  SEARCH_TRACE_DIR,
  SEARCH_TRACE_SWITCH,
} from "../../scripts/search-trace-delete.mjs";
import {
  _resetSearchTraceForTests,
  _searchTraceFlushForTests,
  _searchTracePathsForTests,
  SEARCH_TRACE_MARKER,
  startSearchTrace,
} from "../../resources/search-trace";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const SCRIPT = join(REPO_ROOT, "scripts", "search-trace-delete.mjs");
const roots: string[] = [];

function dataDir(): string {
  const root = mkdtempSync(join(tmpdir(), "flair-trace-delete-"));
  roots.push(root);
  return root;
}

function tracePath(root: string, name: string): string {
  const dir = join(root, SEARCH_TRACE_DIR);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, "{}\n", { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

function writeTraceFile(root: string, name: string, text: string): string {
  const path = tracePath(root, name);
  writeFileSync(path, text, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

function switchFile(root: string): string {
  const path = join(root, SEARCH_TRACE_SWITCH);
  writeFileSync(path, "", { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

function run(root: string, args: string[] = [root]) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", timeout: 30_000 });
}

function journalRows(root: string): any[] {
  return readFileSync(join(root, DELETION_JOURNAL), "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("flair#3405 G3 — refusals leave the trace intact", () => {
  test("a link child is refused by name and nothing is deleted", () => {
    const root = dataDir();
    const kept = writeTraceFile(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    const outside = join(root, "outside.jsonl");
    writeFileSync(outside, "keep me", { mode: 0o600 });
    chmodSync(outside, 0o600);
    symlinkSync(outside, join(root, SEARCH_TRACE_DIR, "1700000000000-1.jsonl"));

    const result = run(root);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("1700000000000-1.jsonl");
    expect(result.stderr).toContain("symbolic link");
    expect(readFileSync(kept, "utf8")).toBe('{"schemaVersion":1}\n');
    expect(readFileSync(outside, "utf8")).toBe("keep me");
    expect(existsSync(join(root, DELETION_JOURNAL))).toBe(false);
  }, 30_000);

  test("an unknown entry is refused by name and nothing is deleted", () => {
    const root = dataDir();
    const kept = writeTraceFile(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    writeTraceFile(root, "notes.txt", "do not delete");
    switchFile(root);

    const result = run(root);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("notes.txt");
    expect(result.stderr).toContain("unknown entry");
    expect(readFileSync(kept, "utf8")).toBe('{"schemaVersion":1}\n');
    expect(readFileSync(join(root, SEARCH_TRACE_DIR, "notes.txt"), "utf8")).toBe("do not delete");
  }, 30_000);

  test("a link at search-trace is refused and its target is untouched", () => {
    const root = dataDir();
    const target = join(root, "target");
    mkdirSync(target);
    const kept = join(target, "1700000000000-0.jsonl");
    writeFileSync(kept, "{}\n");
    switchFile(root);
    symlinkSync(target, join(root, SEARCH_TRACE_DIR));

    const result = run(root);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(SEARCH_TRACE_DIR);
    expect(result.stderr).toContain("symbolic link");
    expect(readFileSync(kept, "utf8")).toBe("{}\n");
    expect(existsSync(kept)).toBe(true);
  }, 30_000);

  test("a switch that is not a regular file is refused and the trace is untouched", () => {
    const root = dataDir();
    const kept = writeTraceFile(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    mkdirSync(join(root, SEARCH_TRACE_SWITCH));

    const result = run(root);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(SEARCH_TRACE_SWITCH);
    expect(result.stderr).toContain("not a regular file");
    expect(readFileSync(kept, "utf8")).toBe('{"schemaVersion":1}\n');
  }, 30_000);

  test("a link at the switch is refused and its target is untouched", () => {
    const root = dataDir();
    const kept = writeTraceFile(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    const outside = join(root, "outside-switch");
    writeFileSync(outside, "");
    symlinkSync(outside, join(root, SEARCH_TRACE_SWITCH));

    const result = run(root);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(SEARCH_TRACE_SWITCH);
    expect(result.stderr).toContain("symbolic link");
    expect(readFileSync(outside, "utf8")).toBe("");
    expect(readFileSync(kept, "utf8")).toBe('{"schemaVersion":1}\n');
  }, 30_000);
});

describe("flair#3405 G3 — grace and post-delete passes", () => {
  test("a child that changes between grace samples delays deletion", async () => {
    const root = dataDir();
    writeTraceFile(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    let created = 0;

    const result = await deleteSearchTrace({
      dataDir: root,
      graceIntervalMs: 20,
      graceMaxMs: 5_000,
      hooks: {
        onSample: ({ count }) => {
          if (count !== 1) return;
          created = Date.now();
          writeTraceFile(root, "1700000000000-1.jsonl", '{"schemaVersion":1}\n');
        },
      },
    });

    expect(result.removed).toBe(true);
    expect(result.samples).toBeGreaterThanOrEqual(3);
    expect(Date.now() - created).toBeGreaterThanOrEqual(20);
    expect(existsSync(join(root, SEARCH_TRACE_DIR))).toBe(false);
  }, 30_000);

  test("a directory that never settles fails with the named error within the bound", async () => {
    const root = dataDir();
    const busy = writeTraceFile(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    const started = Date.now();
    let caught: unknown;

    try {
      await deleteSearchTrace({
        dataDir: root,
        graceIntervalMs: 10,
        graceMaxMs: 200,
        hooks: {
          onSample: () => {
            const now = new Date();
            utimesSync(busy, now, now);
            appendFileSync(busy, "");
          },
        },
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("did not settle");
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(existsSync(busy)).toBe(true);
    expect(existsSync(join(root, DELETION_JOURNAL))).toBe(false);
  }, 30_000);

  test("the journal writes pending before the first unlink and completed after removal", async () => {
    const root = dataDir();
    writeTraceFile(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    writeTraceFile(root, "1700000000000-0.query.jsonl", '{"text":"query"}\n');
    switchFile(root);
    const statusAtUnlink: string[] = [];
    let completedWhilePresent = false;

    const result = await deleteSearchTrace({
      dataDir: root,
      graceIntervalMs: 10,
      hooks: {
        beforeUnlink: () => {
          statusAtUnlink.push(journalRows(root).at(-1).status);
        },
        afterPass: ({ pass }) => {
          if (pass === 0) writeTraceFile(root, "1700000000000-1.jsonl", '{"schemaVersion":1}\n');
          if (
            existsSync(join(root, SEARCH_TRACE_DIR)) &&
            journalRows(root).some((row) => row.status === "completed")
          ) {
            completedWhilePresent = true;
          }
        },
      },
    });

    expect(statusAtUnlink[0]).toBe("pending");
    expect(completedWhilePresent).toBe(false);
    expect(result.passes).toBe(1);
    const rows = journalRows(root);
    expect(rows.map((row) => row.status)).toEqual(["pending", "completed"]);
    expect(rows[1].completedAt >= rows[1].startedAt).toBe(true);
    const mode = statSync(join(root, DELETION_JOURNAL)).mode & 0o777;
    expect(mode).toBe(0o600);
  }, 30_000);

  test("a file created after the first pass is removed by the re-run", async () => {
    const root = dataDir();
    writeTraceFile(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    const late = "1700000000000-9.jsonl";

    const result = await deleteSearchTrace({
      dataDir: root,
      graceIntervalMs: 10,
      hooks: {
        afterPass: ({ pass }) => {
          if (pass === 0) writeTraceFile(root, late, '{"schemaVersion":1}\n');
        },
      },
    });

    expect(result.passes).toBe(1);
    expect(existsSync(join(root, SEARCH_TRACE_DIR))).toBe(false);
    expect(journalRows(root).at(-1).status).toBe("completed");
  }, 30_000);

  test("a directory that keeps refilling fails after the pass bound", async () => {
    const root = dataDir();
    writeTraceFile(root, "1700000000000-0.jsonl", '{"schemaVersion":1}\n');
    switchFile(root);
    let caught: unknown;

    try {
      await deleteSearchTrace({
        dataDir: root,
        graceIntervalMs: 10,
        maxPasses: 2,
        hooks: {
          afterPass: ({ pass }) => {
            writeTraceFile(root, `17000000000${pass}-0.jsonl`, '{"schemaVersion":1}\n');
          },
        },
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("still exists after");
    expect((caught as Error).message).toContain("deletion passes");
    const rows = journalRows(root);
    expect(rows.map((row) => row.status)).toEqual(["pending"]);
  }, 30_000);
});

describe("flair#3405 G3 — journal content", () => {
  test("query text, qh, ids and key bytes never appear in the journal", async () => {
    const root = dataDir();
    const saved = {
      ROOTPATH: process.env.ROOTPATH,
      FLAIR_SEARCH_TRACE: process.env.FLAIR_SEARCH_TRACE,
    };
    process.env.ROOTPATH = root;
    process.env.FLAIR_SEARCH_TRACE = "1";
    writeFileSync(join(root, SEARCH_TRACE_MARKER), "", { mode: 0o600 });
    _resetSearchTraceForTests();
    try {
      const trace = startSearchTrace({
        path: "rest",
        agentId: "agent-a",
        q: "SECRETQUERYTEXT-G3-3405",
        mode: "hybrid",
        filters: { limit: 1, tag: null },
      });
      expect(trace).not.toBeNull();
      trace!.captureLegs({
        vector: [{ id: "SECRETID-ALPHA-G3", updatedAt: "2026-01-01T00:00:00.000Z" }],
        bm25: [],
        fused: [{ id: "SECRETID-ALPHA-G3", updatedAt: "2026-01-01T00:00:00.000Z" }],
      });
      trace!.record({ returned: ["SECRETID-ALPHA-G3"], abstained: false, guarded: false });
      await _searchTraceFlushForTests();
      const paths = _searchTracePathsForTests();
      const line = JSON.parse(readFileSync(paths.linePath, "utf8").trim());
      const key = readFileSync(join(root, SEARCH_TRACE_DIR, "hmac-key")).toString("latin1");

      const result = run(root);
      expect(result.status).toBe(0);
      const text = readFileSync(join(root, DELETION_JOURNAL), "utf8");
      expect(text).not.toContain("SECRETQUERYTEXT-G3-3405");
      expect(text).not.toContain(line.qh);
      expect(text).not.toContain("SECRETID-ALPHA-G3");
      expect(text.includes(key)).toBe(false);
      const rows = journalRows(root);
      expect(rows.map((row) => row.status)).toEqual(["pending", "completed"]);
      expect(rows[1].reason).toBe("time");
      expect(rows[1].counts.files).toBe(3);
      expect(rows[1].counts.lines).toBe(1);
      expect(rows[1].counts.queryEntries).toBe(1);
      expect(rows[1].counts.markers).toBe(0);
      expect(rows[1].counts.bytes).toBeGreaterThan(0);
      expect(rows[1].schemaVersions).toEqual([1]);
    } finally {
      _resetSearchTraceForTests();
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }, 30_000);
});
