/**
 * path-id-coverage-3562.test.ts — each table served over REST says which row a
 * path names (flair#3562).
 *
 * Harper's own `parsePath` cuts an id at its first dot for a content type or a
 * column, so a write to `x.json` reaches the row `x`. resources/path-id.ts has
 * the two rules a table class may use instead. This file reads the sources: a
 * class added without a rule fails here, and so does an `@export` table without
 * a class. The behaviour is in test/integration/path-id-endings-3562.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { resourceClasses, type ResourceClass } from "../helpers/owner-scoped-resource-inventory";

const ROOT = join(import.meta.dir, "..", "..");
const RESOURCES = join(ROOT, "resources");
const WHOLE_ID = "static parsePath = wholePathId;";
const COLUMN_RULE = "static parsePath(path: string, _context: unknown, query: unknown) { return super.parsePath(path, undefined, query); }";
/** Memory has its own rule for a column after the dot; the others refuse every write over REST. */
const COLUMN_RULE_TABLES = ["AgentKeyRegistration", "InstructionVersion", "Memory", "MemoryHostSource"];

const tableClasses = resourceClasses(RESOURCES).filter((c) => c.table !== null);

/** The source of the class's static `parsePath` member on one line, or null. */
function parsePathSource({ file, className }: ResourceClass): string | null {
  const sf = ts.createSourceFile(file, readFileSync(join(RESOURCES, file), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let found: string | null = null;
  const visit = (node: ts.Node): void => {
    if (ts.isClassLike(node) && node.name?.text === className) {
      const member = node.members.find((m) => m.name?.getText(sf) === "parsePath" &&
        ts.canHaveModifiers(m) && ts.getModifiers(m)?.some((x) => x.kind === ts.SyntaxKind.StaticKeyword));
      if (member) found = member.getText(sf).replace(/\s+/g, " ");
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

describe("each table served over REST says which row a path names (#3562)", () => {
  test("the scan finds the table classes", () => {
    expect(tableClasses.length).toBeGreaterThan(20);
    expect(tableClasses.map((c) => c.table)).toContain("Memory");
  });

  for (const c of tableClasses) {
    test(`${c.className} (${c.file}) sets parsePath to its rule`, () => {
      expect(parsePathSource(c)).toBe(COLUMN_RULE_TABLES.includes(c.table as string) ? COLUMN_RULE : WHOLE_ID);
    });
  }

  test("each @export table has such a class", () => {
    const exported = readdirSync(join(ROOT, "schemas")).filter((f) => f.endsWith(".graphql")).flatMap((f) =>
      [...readFileSync(join(ROOT, "schemas", f), "utf8").matchAll(/^type\s+(\w+)\s+@table\b([^{]*)\{/gm)]
        .filter(([, , directives]) => /@export\b/.test(directives))
        .map(([, table]) => table));
    expect(exported.length).toBeGreaterThan(10);
    const served = new Set(tableClasses.map((c) => c.table));
    expect(exported.filter((t) => !served.has(t))).toEqual([]);
  });
});
