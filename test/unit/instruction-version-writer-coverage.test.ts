// flair#2139 S1 — the coverage gate for instruction-version history.
//
// Two tripwires:
//  1. Raw InstructionVersion handles and mutation sinks in resources/**/*.ts are classified,
//     so a NEW writer (a migration, a later slice's reconciler) is a reviewed
//     change to this list, not a silent bypass of the append helper. Same
//     discipline as test/unit/soul-writer-coverage.test.ts.
//  2. Every `recordVersion(` append site is enumerated by file and count.
//     Removing an append (a call in resources/Soul.ts) leaves a classified
//     count with no call site and fails this test — the whole point of the
//     coverage policy: an append cannot disappear unnoticed.
import { expect, test } from "bun:test";
import { Glob } from "bun";
import { readFileSync } from "node:fs";
import { rawTableWriteSites } from "../helpers/raw-table-writers";

const classified = new Map<string, string>([
  ["resources/instruction-version-record.ts:alias-source:(databases as any).flair?.InstructionVersion#1", "Subject-type lock store of the append undo — read-only handle."],
  ["resources/instruction-version-record.ts:alias-source:(databases as any).flair?.InstructionVersion#2", "Head read (readHead) — read-only handle."],
  ["resources/instruction-version-record.ts:alias-source:(databases as any).flair?.InstructionVersion#3", "Subject-type lock store — read-only handle."],
  ["resources/instruction-version-record.ts:alias-source:(databases as any).flair?.InstructionVersion#4", "Raw table handle inside the append transaction."],
  ["resources/instruction-version-record.ts:alias-source:(databases as any).flair.InstructionVersion#1", "Base table handle inside the undo transaction: the resource class overrides delete/get for REST authority, so the row is removed through the base prototype's raw delete."],
  ["resources/instruction-version-record.ts:alias-source:(databases as any).flair.InstructionVersion#2", "Base table handle for the post-commit read that confirms the undo."],
  ["resources/instruction-version-record.ts:writer:table.create#1", "Old Soul tombstone after the destination check."],
  ["resources/instruction-version-record.ts:writer:table.create#2", "Application append for single-row Soul resource writes."],
  ["resources/instruction-version-record.ts:writer:createHash(\"sha256\").update#1", "Hashing, not a table write; listed by the conservative sink scan."],
  ["resources/instruction-version-record.ts:writer:createHash(\"sha256\").update#2", "Hashing, not a table write; listed by the conservative sink scan."],
  ["resources/instruction-version-record.ts:writer:events.create#1", "Instruction event appended beside each version record in the same transaction (#2139 3b)."],
  ["resources/instruction-version-record.ts:writer:events.delete#1", "Instruction event removed with the version record the close compensation takes away (#2642)."],
  ["resources/InstructionVersion.ts:alias-source:(databases as any).flair.InstructionVersion#1", "The resource class extends the table."],
  ["resources/skill-version-write.ts:alias-source:(databases as any).flair?.InstructionVersion#1", "Journal compensation lock."],
  ["resources/skill-version-write.ts:writer:(databases as any).flair.Memory.put#1", "Successor write; Memory table."],
  ["resources/skill-version-write.ts:writer:(databases as any).flair.Memory.put#2", "Predecessor close; Memory table."],
  ["resources/skill-version-write.ts:writer:table.put#1", "Close retry; Memory table."],
  ["resources/write-journal.ts:alias-source:(databases as any).flair.InstructionVersion#1", "Identifies version undo pause points."],
  ["resources/write-journal.ts:writer:this.transactions.delete#1", "In-memory journal bookkeeping."],
  ["resources/write-journal.ts:writer:this.staged.delete#1", "In-memory journal bookkeeping."],
]);

test("raw InstructionVersion handles and mutation sinks in resources/**/*.ts have explicit classifications", () => {
  const sites = [...new Glob("resources/**/*.ts").scanSync(".")].flatMap((file) => rawTableWriteSites(file, readFileSync(file, "utf8"), "InstructionVersion"));
  expect(sites.filter((site) => !classified.has(site.key)).map((site) => site.key)).toEqual([]);
  expect([...classified.keys()].filter((key) => !sites.some((site) => site.key === key))).toEqual([]);
});

test("a new direct, aliased or computed writer fails classification", () => {
  for (const source of [
    "databases.flair.InstructionVersion.put(row)",
    "databases.flair.InstructionVersion.create(row)",
    "const t = databases.flair.InstructionVersion; t.delete(id)",
    'const db = databases.flair; db["InstructionVersion"].patch(row)',
  ]) {
    const sites = rawTableWriteSites("resources/NewWriter.ts", source, "InstructionVersion");
    expect(sites.some((site) => site.kind === "writer" && !classified.has(site.key)), source).toBe(true);
  }
});

// The append enumeration. resources/Soul.ts wires recordVersion into post(),
// put(), patch() and delete(); resources/skill-version-write.ts wires it into
// the skill create/update/delete path; resources/RestoreSkill.ts records a restored
// skill; instruction-version-record.ts is the one declaration. Removing any one of those calls changes this map and fails.
const EXPECTED_APPEND_SITES: Record<string, number> = {
  "resources/instruction-version-record.ts": 1,
  "resources/Soul.ts": 4,
  "resources/skill-version-write.ts": 1,
  "resources/RestoreSkill.ts": 1,
};

test("every recordVersion append site is enumerated; removing one fails this test", () => {
  const found: Record<string, number> = {};
  for (const file of new Glob("resources/**/*.ts").scanSync(".")) {
    const count = (readFileSync(file, "utf8").match(/recordVersion\(/g) ?? []).length;
    if (count > 0) found[file] = count;
  }
  expect(found).toEqual(EXPECTED_APPEND_SITES);
});
