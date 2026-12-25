/**
 * path-id-coverage-3562.test.ts — each table served over REST says which row a
 * path names (flair#3562).
 *
 * Harper's own `parsePath` cuts an id at its first dot for a content type or a
 * column, so a write to `x.json` reaches the row `x`. resources/path-id.ts says
 * what a table class sets instead. This file reads the sources: a class added
 * without a rule fails here, and so does an `@export` table without a class.
 *
 * A resource that is no table can take an id from its path as well. Each one the
 * registration census knows is therefore in one of the three lists below, and a
 * new one fails here until it is added to the list that fits. A listed class that
 * starts to read its path later is not noticed.
 *
 * The behaviour is in test/integration/path-id-endings-3562.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import ts from "typescript";
import { resourceClasses, type ResourceClass } from "../helpers/owner-scoped-resource-inventory";

const ROOT = join(import.meta.dir, "..", "..");
const RESOURCES = join(ROOT, "resources");
const WHOLE_ID = "static parsePath = wholePathId;";
/** Memory has its own rule for a column after the dot (resources/memory-id-guard.ts). */
const MEMORY_RULE = "static parsePath(path: string, _context: unknown, query: unknown) { return super.parsePath(path, undefined, query); }";

/** The id in the path is a row id: these need the rule a table has. */
const TAKES_ROW_ID = ["FeedMemories", "FeedSouls"];
/** The id in the path is an agent id: these refuse an id Harper cut (resources/path-id-rewrite.ts). */
const TAKES_AGENT_ID = [
  "AdminMemoryCandidates", "AgentCard", "AgentReadPosition", "MCPClientMetadata",
  "MessageDeadLetter", "MessageInbox", "OrgEventCatchup", "WorkspaceLatest",
];
/** No id is taken from the path. AgentAdminMutation refuses a path that has one. */
const TAKES_NO_ID = [
  "A2AAdapter", "Admin", "AdminConnectors", "AdminDashboard", "AdminIdp", "AdminInstance", "AdminMemory",
  "AdminPrincipals", "AgentAdminMutation", "AgentKeyRegister", "AgentSeed", "AttentionQuery",
  "AutoPromoteCandidates", "BootstrapMemories", "ConsolidateMemories", "FederationInstance", "FederationPair",
  "FederationPeers", "FederationRetries", "FederationSync", "Health", "HealthDetail", "MemoryArchive",
  "MemoryDedupStats", "MemoryMaintenance", "MemoryPurge", "MemoryReindex", "MessageAck", "MessageSweep",
  "OAuthAuthorize", "OAuthMetadata", "OAuthRegister", "OAuthRevoke", "OAuthToken", "OrgEventMaintenance",
  "PromoteMemoryCandidate", "RecordUsage", "ReflectMemories", "RestoreSkill", "SemanticSearch", "SkillScan", "TeamDirectory", "a2a",
];

const tableClasses = resourceClasses(RESOURCES).filter((c) => c.table !== null);

/** The file of each registered resource that is no table, by its name (registration census). */
const otherResources = new Map(
  Object.entries(JSON.parse(readFileSync(join(ROOT, "test/fixtures/registration-census-manifest.json"), "utf8")).resources as Record<string, { category: string; source: string }>)
    .filter(([, r]) => r.category === "resource")
    .map(([name, r]) => [name, basename(r.source, ".js") + ".ts"]),
);

type ClassRef = Pick<ResourceClass, "file" | "className">;

function classNode({ file, className }: ClassRef): ts.ClassLikeDeclaration | null {
  const sf = ts.createSourceFile(file, readFileSync(join(RESOURCES, file), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let found: ts.ClassLikeDeclaration | null = null;
  const visit = (node: ts.Node): void => {
    if (ts.isClassLike(node) && node.name?.text === className) found = node;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** The source of the class's static `parsePath` member on one line, or null. */
function parsePathSource(c: ClassRef): string | null {
  const member = classNode(c)?.members.find((m) => m.name?.getText() === "parsePath" &&
    ts.canHaveModifiers(m) && ts.getModifiers(m)?.some((x) => x.kind === ts.SyntaxKind.StaticKeyword));
  return member?.getText().replace(/\s+/g, " ") ?? null;
}

describe("each table served over REST says which row a path names (#3562)", () => {
  test("the scan finds the table classes", () => {
    expect(tableClasses.length).toBeGreaterThan(20);
    expect(tableClasses.map((c) => c.table)).toContain("Memory");
  });

  for (const c of tableClasses) {
    test(`${c.className} (${c.file}) sets parsePath to its rule`, () => {
      expect(parsePathSource(c)).toBe(c.table === "Memory" ? MEMORY_RULE : WHOLE_ID);
    });
  }

  test("each @export table has such a class", () => {
    const exported = readdirSync(join(ROOT, "schemas")).filter((f) => f.endsWith(".graphql")).flatMap((f) =>
      [...readFileSync(join(ROOT, "schemas", f), "utf8").matchAll(/^type\s+(\w+)\s+([^{]*)\{/gm)]
        .filter(([, , directives]) => /@table\b/.test(directives) && /@export\b/.test(directives))
        .map(([, table]) => table));
    expect(exported.length).toBeGreaterThan(10);
    const served = new Set(tableClasses.map((c) => c.table));
    expect(exported.filter((t) => !served.has(t))).toEqual([]);
  });
});

describe("each other resource says what the id in its path is (#3562)", () => {
  test("each one the registration census knows is in one list", () => {
    expect([...TAKES_ROW_ID, ...TAKES_AGENT_ID, ...TAKES_NO_ID].sort()).toEqual([...otherResources.keys()].sort());
  });

  for (const className of TAKES_ROW_ID) {
    test(`${className} takes the path as the row id`, () => {
      expect(parsePathSource({ file: otherResources.get(className)!, className })).toBe(WHOLE_ID);
    });
  }

  for (const className of TAKES_AGENT_ID) {
    test(`${className} refuses an agent id that Harper cut`, () => {
      expect(classNode({ file: otherResources.get(className)!, className })?.getText()).toContain("refuseRewrittenAgentId(");
    });
  }
});
