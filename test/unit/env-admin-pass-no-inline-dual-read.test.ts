/**
 * env-admin-pass-no-inline-dual-read.test.ts — Issue #3093.
 *
 * Lists the only places in src/ allowed to read the admin password variables
 * (FLAIR_ADMIN_PASS or HDB_ADMIN_PASSWORD) directly, and checks counted reads
 * against them.
 * The scanner counts the listed process.env reads per file, walking the TypeScript
 * AST for property access and string-literal element access through parentheses
 * and type assertions (as, satisfies, <Type>, !). A read is authorized when the
 * source text of the read, or of an enclosing node up to the nearest block or
 * function, matches an allowlist entry's source-text pattern. Because it matches
 * source text, a pattern can also match comment text inside that span; matching
 * the read's own syntax is a follow-up.
 *
 * Other forms (destructuring process.env, an alias such as const env = process.env,
 * or a computed key that is not a literal) are not counted.
 *
 * It requires the total AST reads in each file to equal the sum of that file's
 * allowed read counts, and each allowlist entry to authorize exactly its expected
 * number of AST reads.
 *
 * Each exception names a source-text pattern for the expression it allows, how
 * many AST reads it accounts for, and its rationale:
 *   - lib/auth-resolve.ts:
 *       - Definition of the envAdminPass() helper itself (reads: 2)
 *       - Diagnostic recording of adminPassEnvVar for FLAIR_ADMIN_PASS (reads: 1)
 *       - Diagnostic recording of adminPassEnvVar for HDB_ADMIN_PASSWORD (reads: 1)
 *       - Target disambiguation in resolveLocalAdminPass() (reads: 2)
 *       - adminPassSource() names FLAIR_ADMIN_PASS or HDB_ADMIN_PASSWORD as a direct send's credential source (#3232) (reads: 4)
 *   - commands/status.ts:
 *       - status --bootstrap keeps main's HDB-first order (#3105 review) (reads: 2)
 *       - status --bootstrap names the variable its credential came from, for the credential check (#3232) (reads: 1)
 *   - commands/keys.ts:
 *       - the Instance read names whether its credential came from FLAIR_ADMIN_PASS or the admin-pass file, for the credential check (#3232) (reads: 1)
 *   - commands/service.ts:
 *       - Direct start: HDB_ADMIN_PASSWORD takes precedence as Harper's bootstrap variable (reads: 2)
 *       - Service status: inspects HDB_ADMIN_PASSWORD for server status check (reads: 1)
 *   - cli.ts:
 *       - Restart direct start: HDB_ADMIN_PASSWORD takes precedence as Harper's bootstrap variable (reads: 2)
 *       - Harness/doctor: diagnostic inspect of HDB_ADMIN_PASSWORD (reads: 1)
 *       - Direct spawn health check: reads HDB_ADMIN_PASSWORD (reads: 1)
 *       - Direct spawn waitHealthy: reads HDB_ADMIN_PASSWORD (reads: 1)
 *   - commands/init.ts:
 *       - Install options read: checks opts.flairAdminPass || FLAIR_ADMIN_PASS (reads: 1)
 *       - Init branch condition: checks process.env.FLAIR_ADMIN_PASS (reads: 1)
 *       - Init branch assignment: reads process.env.FLAIR_ADMIN_PASS (reads: 1)
 *       - Init fallback branch condition: checks process.env.HDB_ADMIN_PASSWORD (reads: 1)
 *       - Init fallback branch assignment: reads process.env.HDB_ADMIN_PASSWORD (reads: 1)
 *   - Commands intentionally reading only FLAIR_ADMIN_PASS:
 *       - commands/agent.ts: rotate-key and remove reads (reads: 2)
 *       - commands/federation.ts: show and teardown reads (reads: 2),
 *         and resolveFederationAdminPass ambient fallback (reads: 1)
 *       - commands/rem.ts: cancel read (reads: 1)
 *       - commands/backup-approval.ts: operator credential read (reads: 1)
 *       - commands/backup.ts: backup command read (reads: 1)
 *       - commands/export.ts: export command read (reads: 1)
 *       - commands/grant.ts: add and revoke reads (reads: 2)
 *       - commands/idp.ts: create, delete, set-default, and sync reads (reads: 4)
 *       - commands/import.ts: import command read (reads: 1)
 *       - commands/integrity.ts: verify and repair reads (reads: 2)
 *       - commands/mcp.ts: dryRun read (reads: 1)
 *       - commands/principal.ts: local status/promote/recheck read, never an automatic remote fallback (reads: 1), list read (reads: 1)
 *       - commands/restore.ts: restore command read (reads: 1)
 *       - commands/test.ts: test guard condition check (reads: 1)
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";

const SRC_DIR = resolve(import.meta.dir, "..", "..", "src");

export interface AllowedRead {
  file: string;
  pattern: RegExp;
  count?: number;
  reads: number;
  reason: string;
}

export const ALLOWED_READS: AllowedRead[] = [
  // 1. Definition site in auth-resolve.ts
  {
    file: "lib/auth-resolve.ts",
    pattern: /return process\.env\.FLAIR_ADMIN_PASS \|\| process\.env\.HDB_ADMIN_PASSWORD \|\| undefined;/,
    reads: 2,
    reason: "Definition of the envAdminPass() helper itself",
  },
  // 2. Diagnostic recording of which ambient env var was used
  {
    file: "lib/auth-resolve.ts",
    pattern: /adminPassEnvVar = process\.env\.FLAIR_ADMIN_PASS/,
    reads: 1,
    reason: "Diagnostic recording of FLAIR_ADMIN_PASS ambient env var in auth resolution (also names the credential guard's source, flair#3232)",
  },
  {
    file: "lib/auth-resolve.ts",
    pattern: /process\.env\.HDB_ADMIN_PASSWORD \? "HDB_ADMIN_PASSWORD" : undefined/,
    reads: 1,
    reason: "Diagnostic recording of HDB_ADMIN_PASSWORD ambient env var in auth resolution",
  },
  // 2b. Naming the variable a direct send's password came from (adminPassSource)
  {
    file: "lib/auth-resolve.ts",
    pattern: /if \(process\.env\.FLAIR_ADMIN_PASS && pass === process\.env\.FLAIR_ADMIN_PASS\) return "FLAIR_ADMIN_PASS";/,
    reads: 2,
    reason: "adminPassSource names FLAIR_ADMIN_PASS as a direct send's credential source for the credential guard (flair#3232)",
  },
  {
    file: "lib/auth-resolve.ts",
    pattern: /if \(process\.env\.HDB_ADMIN_PASSWORD && pass === process\.env\.HDB_ADMIN_PASSWORD\) return "HDB_ADMIN_PASSWORD";/,
    reads: 2,
    reason: "adminPassSource names HDB_ADMIN_PASSWORD as a direct send's credential source for the credential guard (flair#3232)",
  },
  // 3. Local/remote target disambiguation
  {
    file: "lib/auth-resolve.ts",
    pattern: /if \(process\.env\.FLAIR_ADMIN_PASS\) return process\.env\.FLAIR_ADMIN_PASS;/,
    reads: 2,
    reason: "resolveLocalAdminPass target disambiguation intentionally reads only FLAIR_ADMIN_PASS",
  },
  // 4. Two direct-start sites where HDB_ADMIN_PASSWORD takes precedence
  {
    file: "commands/service.ts",
    pattern: /const adminPass = process\.env\.HDB_ADMIN_PASSWORD \|\| process\.env\.FLAIR_ADMIN_PASS \|\| "";/,
    reads: 2,
    reason: "Harper direct start: HDB_ADMIN_PASSWORD takes precedence as Harper's bootstrap variable (#3093)",
  },
  {
    file: "cli.ts",
    pattern: /const adminPass = process\.env\.HDB_ADMIN_PASSWORD \|\| process\.env\.FLAIR_ADMIN_PASS \|\| "";/,
    reads: 2,
    reason: "Harper restart direct start: HDB_ADMIN_PASSWORD takes precedence as Harper's bootstrap variable (#3093)",
  },
  // 5. Init's separate ordered reads
  {
    file: "commands/init.ts",
    pattern: /let flairAdminPass = opts\.flairAdminPass \|\| process\.env\.FLAIR_ADMIN_PASS;/,
    reads: 1,
    reason: "init install options read intentionally checks only FLAIR_ADMIN_PASS",
  },
  {
    file: "commands/init.ts",
    pattern: /if \(process\.env\.FLAIR_ADMIN_PASS\)/,
    reads: 1,
    reason: "init branch condition intentionally checks only FLAIR_ADMIN_PASS",
  },
  {
    file: "commands/init.ts",
    pattern: /adminPass = process\.env\.FLAIR_ADMIN_PASS;/,
    reads: 1,
    reason: "init branch assignment intentionally reads only FLAIR_ADMIN_PASS",
  },
  {
    file: "commands/init.ts",
    pattern: /if \(process\.env\.HDB_ADMIN_PASSWORD\)/,
    reads: 1,
    reason: "init fallback branch condition intentionally checks only HDB_ADMIN_PASSWORD",
  },
  {
    file: "commands/init.ts",
    pattern: /adminPass = process\.env\.HDB_ADMIN_PASSWORD;/,
    reads: 1,
    reason: "init fallback branch assignment intentionally reads only HDB_ADMIN_PASSWORD",
  },
  // 6. Reads that intentionally take only HDB_ADMIN_PASSWORD
  {
    file: "commands/service.ts",
    pattern: /adminPass: process\.env\.HDB_ADMIN_PASSWORD \?\? "",/,
    reads: 1,
    reason: "Service status intentionally checks only HDB_ADMIN_PASSWORD",
  },
  {
    file: "cli.ts",
    pattern: /deps\.adminPass \?\? process\.env\.HDB_ADMIN_PASSWORD \?\? "",/,
    reads: 1,
    reason: "Harness/doctor intentionally checks only HDB_ADMIN_PASSWORD",
  },
  {
    file: "cli.ts",
    pattern: /adminPass: process\.env\.HDB_ADMIN_PASSWORD \?\? "",/,
    reads: 1,
    reason: "Direct spawn health check intentionally checks only HDB_ADMIN_PASSWORD",
  },
  {
    file: "cli.ts",
    pattern: /waitForHealth\(port, DEFAULT_ADMIN_USER, process\.env\.HDB_ADMIN_PASSWORD \?\? "", STARTUP_TIMEOUT_MS\)/,
    reads: 1,
    reason: "Direct spawn waitHealthy intentionally checks only HDB_ADMIN_PASSWORD",
  },
  // 7. Commands intentionally taking only FLAIR_ADMIN_PASS
  {
    file: "commands/agent.ts",
    pattern: /const adminPass: string = opts\.adminPass \?\? process\.env\.FLAIR_ADMIN_PASS \?\? "";/,
    reads: 2,
    reason: "agent rotate-key and agent remove intentionally read only FLAIR_ADMIN_PASS",
  },
  {
    file: "commands/backup-approval.ts",
    pattern: /const adminPass: string = opts\.adminPass \?\? process\.env\.FLAIR_ADMIN_PASS \?\? "";/,
    reads: 1,
    reason: "backup-approval intentionally reads only FLAIR_ADMIN_PASS",
  },
  {
    file: "commands/backup.ts",
    pattern: /const adminPass: string = opts\.adminPass \?\? process\.env\.FLAIR_ADMIN_PASS \?\? "";/,
    reads: 1,
    reason: "backup intentionally reads only FLAIR_ADMIN_PASS",
  },
  {
    file: "commands/export.ts",
    pattern: /const adminPass: string = opts\.adminPass \?\? process\.env\.FLAIR_ADMIN_PASS \?\? "";/,
    reads: 1,
    reason: "export intentionally reads only FLAIR_ADMIN_PASS",
  },
  {
    file: "commands/federation.ts",
    pattern: /const adminPass: string = opts\.adminPass \?\? process\.env\.FLAIR_ADMIN_PASS \?\? "";/,
    reads: 2,
    reason: "federation show and federation teardown intentionally read only FLAIR_ADMIN_PASS",
  },
  {
    file: "commands/federation.ts",
    pattern: /const adminPass = resolveFederationAdminPass\(opts, process\.env\.FLAIR_ADMIN_PASS\);/,
    reads: 1,
    reason: "resolveFederationAdminPass ambient fallback intentionally reads only FLAIR_ADMIN_PASS",
  },
  {
    file: "commands/grant.ts",
    pattern: /const adminPass: string = opts\.adminPass \?\? process\.env\.FLAIR_ADMIN_PASS \?\? "";/,
    reads: 2,
    reason: "grant add and grant revoke intentionally read only FLAIR_ADMIN_PASS",
  },
  {
    file: "commands/idp.ts",
    pattern: /const adminPass: string = opts\.adminPass \?\? process\.env\.FLAIR_ADMIN_PASS \?\? "";/,
    reads: 4,
    reason: "idp create, delete, set-default, and sync intentionally read only FLAIR_ADMIN_PASS",
  },
  {
    file: "commands/import.ts",
    pattern: /const adminPass: string = opts\.adminPass \?\? process\.env\.FLAIR_ADMIN_PASS \?\? "";/,
    reads: 1,
    reason: "import intentionally reads only FLAIR_ADMIN_PASS",
  },
  {
    file: "commands/integrity.ts",
    pattern: /const adminPass: string = opts\.adminPass \?\? process\.env\.FLAIR_ADMIN_PASS \?\? "";/,
    reads: 2,
    reason: "integrity verify and integrity repair intentionally read only FLAIR_ADMIN_PASS",
  },
  {
    file: "commands/mcp.ts",
    pattern: /const adminPass = dryRun \? \(opts\.adminPass \?\? process\.env\.FLAIR_ADMIN_PASS \?\? ""\) : resolveLocalAdminPass\(opts\.adminPass, \/\* isRemoteTarget \*\/ true\);/,
    reads: 1,
    reason: "mcp dryRun check intentionally reads only FLAIR_ADMIN_PASS",
  },
  {
    file: "commands/principal.ts",
    pattern: /const adminPass: string = opts\.adminPass \?\? process\.env\.FLAIR_ADMIN_PASS \?\? "";/,
    reads: 1,
    reason: "principal list intentionally reads only FLAIR_ADMIN_PASS",
  },
  {
    file: "commands/principal.ts",
    pattern: /const adminPass = opts\.adminPass \?\? process\.env\.FLAIR_ADMIN_PASS;/,
    reads: 1,
    reason: "local status, promote and recheck intentionally read FLAIR_ADMIN_PASS; a remote target never falls back to it automatically, though an operator can pass an equal value explicitly",
  },
  {
    file: "commands/rem.ts",
    pattern: /const adminPass: string = opts\.adminPass \?\? process\.env\.FLAIR_ADMIN_PASS \?\? "";/,
    reads: 1,
    reason: "rem cancel intentionally reads only FLAIR_ADMIN_PASS",
  },
  {
    file: "commands/restore.ts",
    pattern: /const adminPass: string = opts\.adminPass \?\? process\.env\.FLAIR_ADMIN_PASS \?\? "";/,
    reads: 1,
    reason: "restore intentionally reads only FLAIR_ADMIN_PASS",
  },
  {
    file: "commands/test.ts",
    pattern: /if \(!agentId && !process\.env\.FLAIR_ADMIN_PASS\) \{/,
    reads: 1,
    reason: "test guard condition intentionally checks only FLAIR_ADMIN_PASS",
  },
  // 8. status --bootstrap keeps main's HDB-first order
  {
    file: "commands/status.ts",
    pattern: /const adminPass = process\.env\.HDB_ADMIN_PASSWORD \|\| process\.env\.FLAIR_ADMIN_PASS;/,
    reads: 2,
    reason: "status --bootstrap keeps main's HDB-first order (#3105 review)",
  },
  // 9. The credential check names where a credential came from (#3232)
  {
    file: "commands/status.ts",
    pattern: /const adminPassSource = process\.env\.HDB_ADMIN_PASSWORD \? "HDB_ADMIN_PASSWORD" : "FLAIR_ADMIN_PASS";/,
    reads: 1,
    reason: "status --bootstrap names the variable its HDB-first credential came from, for the credential check (#3232)",
  },
  {
    file: "commands/keys.ts",
    pattern: /source: pass === process\.env\.FLAIR_ADMIN_PASS \? "FLAIR_ADMIN_PASS" : "~\/\.flair\/admin-pass",/,
    reads: 1,
    reason: "the Instance read names whether its credential came from FLAIR_ADMIN_PASS or the admin-pass file, for the credential check (#3232)",
  },
];

function unwrapExpression(node: ts.Expression): ts.Expression {
  let curr: ts.Expression = node;
  while (true) {
    if (ts.isParenthesizedExpression(curr)) {
      curr = curr.expression;
    } else if (ts.isAsExpression(curr)) {
      curr = curr.expression;
    } else if (ts.isTypeAssertionExpression(curr)) {
      curr = curr.expression;
    } else if (ts.isNonNullExpression(curr)) {
      curr = curr.expression;
    } else if (ts.isSatisfiesExpression && ts.isSatisfiesExpression(curr)) {
      curr = curr.expression;
    } else {
      break;
    }
  }
  return curr;
}

function isProcessEnv(node: ts.Expression): boolean {
  const unwrapped = unwrapExpression(node);
  if (!ts.isPropertyAccessExpression(unwrapped)) return false;
  const innerReceiver = unwrapExpression(unwrapped.expression);
  return (
    ts.isIdentifier(innerReceiver) &&
    innerReceiver.text === "process" &&
    unwrapped.name.text === "env"
  );
}

export interface AmbientReadAst {
  node: ts.Node;
  variable: string;
  line: number;
  character: number;
  text: string;
}

export function findAmbientReadsInAst(sourceFile: ts.SourceFile): AmbientReadAst[] {
  const reads: AmbientReadAst[] = [];

  function visit(node: ts.Node) {
    if (ts.isPropertyAccessExpression(node)) {
      if (isProcessEnv(node.expression)) {
        const prop = node.name.text;
        if (prop === "FLAIR_ADMIN_PASS" || prop === "HDB_ADMIN_PASSWORD") {
          const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
          reads.push({
            node,
            variable: prop,
            line: line + 1,
            character: character + 1,
            text: node.getText(sourceFile),
          });
        }
      }
    } else if (ts.isElementAccessExpression(node)) {
      if (isProcessEnv(node.expression)) {
        let arg: string | null = null;
        const argExpr = node.argumentExpression ? unwrapExpression(node.argumentExpression) : null;
        if (argExpr && (ts.isStringLiteral(argExpr) || ts.isNoSubstitutionTemplateLiteral(argExpr))) {
          arg = argExpr.text;
        }
        if (arg === "FLAIR_ADMIN_PASS" || arg === "HDB_ADMIN_PASSWORD") {
          const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
          reads.push({
            node,
            variable: arg,
            line: line + 1,
            character: character + 1,
            text: node.getText(sourceFile),
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return reads;
}

function matchesAstRead(read: AmbientReadAst, entry: AllowedRead, sf: ts.SourceFile): boolean {
  if (!entry.pattern.source.includes(read.variable)) {
    return false;
  }
  let curr: ts.Node | undefined = read.node;
  while (curr && !ts.isSourceFile(curr)) {
    if (
      ts.isBlock(curr) ||
      ts.isFunctionDeclaration(curr) ||
      ts.isMethodDeclaration(curr) ||
      ts.isFunctionExpression(curr) ||
      ts.isArrowFunction(curr)
    ) {
      break;
    }
    const text = curr.getText(sf);
    if (entry.pattern.test(text)) {
      return true;
    }
    curr = curr.parent;
  }
  return false;
}

function walkTsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      files.push(...walkTsFiles(fullPath));
    } else if (entry.endsWith(".ts")) {
      files.push(fullPath);
    }
  }
  return files;
}

export function scanFileLines(
  relPath: string,
  content: string,
  allowlist: AllowedRead[]
): { file: string; line: number; text: string; message?: string }[] {
  const violations: { file: string; line: number; text: string; message?: string }[] = [];
  const fileEntries = allowlist.filter((entry) => entry.file === relPath);

  // Quick exit if file has neither ambient reads nor allowlist entries
  const containsKeywords = content.includes("FLAIR_ADMIN_PASS") || content.includes("HDB_ADMIN_PASSWORD");
  if (!containsKeywords && fileEntries.length === 0) {
    return [];
  }

  // 1. Walk AST to find property access and string-literal element access on process.env
  // naming either variable, through parentheses and type assertions. Other forms (destructuring,
  // aliases, computed non-literal keys) are not counted.
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true);
  const astReads = findAmbientReadsInAst(sf);
  const totalActualReads = astReads.length;
  const totalAllowedReads = fileEntries.reduce(
    (sum, entry) => sum + (entry.reads ?? entry.count),
    0
  );

  if (totalActualReads !== totalAllowedReads) {
    violations.push({
      file: relPath,
      line: 0,
      text: `total ambient reads in AST: ${totalActualReads}`,
      message: `${relPath} has ${totalActualReads} ambient read(s) in syntax tree; expected exactly ${totalAllowedReads}.`,
    });
  }

  // 2. Check each AST read's enclosing source text against the allowlist's source-text patterns.
  const readsAuthorizedPerEntry = new Map<AllowedRead, number>();
  for (const entry of fileEntries) {
    readsAuthorizedPerEntry.set(entry, 0);
  }

  for (const read of astReads) {
    const matchedEntry = fileEntries.find((entry) => matchesAstRead(read, entry, sf));
    if (!matchedEntry) {
      violations.push({
        file: relPath,
        line: read.line,
        text: read.text,
        message: `Unexpected ambient read outside allowlist at line ${read.line}: ${read.text}`,
      });
    } else {
      readsAuthorizedPerEntry.set(
        matchedEntry,
        (readsAuthorizedPerEntry.get(matchedEntry) ?? 0) + 1
      );
    }
  }

  // 3. Verify each allowlist entry authorizes its exact expected AST read count.
  for (const entry of fileEntries) {
    const actualReads = readsAuthorizedPerEntry.get(entry) ?? 0;
    const expectedReads = entry.reads ?? entry.count;
    if (actualReads !== expectedReads) {
      violations.push({
        file: relPath,
        line: 0,
        text: entry.pattern.source,
        message: `Allowlist pattern (${entry.reason}) authorized ${actualReads} read(s) in AST; expected exactly ${expectedReads}.`,
      });
    }
  }

  return violations;
}

describe("source scanner: envAdminPass allowlist (#3093)", () => {
  test("pins AST property access and string-literal element access on process.env through parentheses and type assertions", () => {
    const tsFiles = walkTsFiles(SRC_DIR);
    const violations: { file: string; line: number; text: string }[] = [];

    for (const file of tsFiles) {
      const relPath = relative(SRC_DIR, file).replace(/\\/g, "/");
      const content = readFileSync(file, "utf-8");
      violations.push(...scanFileLines(relPath, content, ALLOWED_READS));
    }

    expect(violations).toEqual([]);
  }, 20000);

  describe("mutation cases", () => {
    test("a fixture with a bare read fails", () => {
      const fixture = `
        const pass = process.env.FLAIR_ADMIN_PASS;
      `;
      const violations = scanFileLines("commands/custom.ts", fixture, ALLOWED_READS);
      expect(violations.length).toBeGreaterThanOrEqual(1);
      expect(violations.some((v) => v.text.includes("process.env.FLAIR_ADMIN_PASS"))).toBe(true);
    });

    test("a fixture with a parenthesised (a || b) fails", () => {
      const fixture = `
        const pass = (process.env.HDB_ADMIN_PASSWORD || process.env.FLAIR_ADMIN_PASS);
      `;
      const violations = scanFileLines("commands/custom.ts", fixture, ALLOWED_READS);
      expect(violations.length).toBeGreaterThanOrEqual(1);
      expect(violations.some((v) => v.text.includes("process.env.HDB_ADMIN_PASSWORD"))).toBe(true);
    });

    test("an envAdminPass() call passes with zero violations", () => {
      const fixture = `
        import { envAdminPass } from "../lib/auth-resolve.js";
        const pass = envAdminPass() || "";
      `;
      const violations = scanFileLines("commands/custom.ts", fixture, ALLOWED_READS);
      expect(violations).toEqual([]);
    });

    test("scanner goes red on an extra bare read in commands/agent.ts", () => {
      const original = readFileSync(join(SRC_DIR, "commands", "agent.ts"), "utf-8");
      // Swapping the helper call at agent list back to a bare read
      const mutated = original.replace(
        "opts.adminPass ?? envAdminPass() ?? \"\"",
        "opts.adminPass || process.env.FLAIR_ADMIN_PASS || \"\""
      );
      expect(mutated).not.toBe(original);
      const violations = scanFileLines("commands/agent.ts", mutated, ALLOWED_READS);
      expect(violations.length).toBeGreaterThanOrEqual(1);
      expect(violations.some((v) => v.text.includes("process.env.FLAIR_ADMIN_PASS"))).toBe(true);
    });

    test("scanner goes red on an extra bare read in commands/federation.ts", () => {
      const original = readFileSync(join(SRC_DIR, "commands", "federation.ts"), "utf-8");
      // Swapping the helper call at federation pair back to a bare read
      const mutated = original.replace(
        "envAdminPass(),",
        "process.env.FLAIR_ADMIN_PASS,"
      );
      expect(mutated).not.toBe(original);
      const violations = scanFileLines("commands/federation.ts", mutated, ALLOWED_READS);
      expect(violations.length).toBeGreaterThanOrEqual(1);
      expect(violations.some((v) => v.text.includes("process.env.FLAIR_ADMIN_PASS"))).toBe(true);
    });

    test("scanner goes red on an extra bare read in commands/rem.ts", () => {
      const original = readFileSync(join(SRC_DIR, "commands", "rem.ts"), "utf-8");
      // Swapping the helper call at rem nightly back to a bare read
      const mutated = original.replace(
        "opts.adminPass ?? envAdminPass() ?? \"\"",
        "opts.adminPass || process.env.FLAIR_ADMIN_PASS || \"\""
      );
      expect(mutated).not.toBe(original);
      const violations = scanFileLines("commands/rem.ts", mutated, ALLOWED_READS);
      expect(violations.length).toBeGreaterThanOrEqual(1);
      expect(violations.some((v) => v.text.includes("process.env.FLAIR_ADMIN_PASS"))).toBe(true);
    });

    test("scanner goes red on an extra read on an allowed line", () => {
      const original = readFileSync(join(SRC_DIR, "commands", "agent.ts"), "utf-8");
      const target = 'const adminPass: string = opts.adminPass ?? process.env.FLAIR_ADMIN_PASS ?? "";';
      // Adding a second bare read to a line that already holds an allowed expression
      const mutated = original.replace(
        target,
        `${target} const extra = process.env.FLAIR_ADMIN_PASS;`
      );
      expect(mutated).not.toBe(original);
      const violations = scanFileLines("commands/agent.ts", mutated, ALLOWED_READS);
      expect(violations.length).toBeGreaterThanOrEqual(1);
      expect(violations.some((v) => v.message?.includes("expected exactly"))).toBe(true);
    });

    test("scanner goes red on a missing allowed occurrence", () => {
      const original = readFileSync(join(SRC_DIR, "commands", "agent.ts"), "utf-8");
      const target = 'const adminPass: string = opts.adminPass ?? process.env.FLAIR_ADMIN_PASS ?? "";';
      // Removing one of the two allowed occurrences
      const mutated = original.replace(
        target,
        'const adminPass: string = opts.adminPass ?? "";'
      );
      expect(mutated).not.toBe(original);
      const violations = scanFileLines("commands/agent.ts", mutated, ALLOWED_READS);
      expect(violations.length).toBeGreaterThanOrEqual(1);
      expect(violations.some((v) => v.message?.includes("expected exactly"))).toBe(true);
    });

    test("scanner goes red on an element access read with string literal: process.env[\"FLAIR_ADMIN_PASS\"]", () => {
      const original = readFileSync(join(SRC_DIR, "commands", "agent.ts"), "utf-8");
      // Baseline check: original file passes cleanly
      expect(scanFileLines("commands/agent.ts", original, ALLOWED_READS)).toEqual([]);

      // Red mutation: swapping property access to element access
      const target = 'const adminPass: string = opts.adminPass ?? process.env.FLAIR_ADMIN_PASS ?? "";';
      const mutated = original.replace(
        target,
        'const adminPass: string = opts.adminPass ?? process.env["FLAIR_ADMIN_PASS"] ?? "";'
      );
      expect(mutated).not.toBe(original);
      const violations = scanFileLines("commands/agent.ts", mutated, ALLOWED_READS);
      expect(violations.length).toBeGreaterThanOrEqual(1);
      expect(violations.some((v) => v.message?.includes("Unexpected ambient read"))).toBe(true);
    });

    test("scanner goes red on a split-line property access: process.env.\\nFLAIR_ADMIN_PASS", () => {
      const original = readFileSync(join(SRC_DIR, "commands", "agent.ts"), "utf-8");
      // Baseline check: original file passes cleanly
      expect(scanFileLines("commands/agent.ts", original, ALLOWED_READS)).toEqual([]);

      // Red mutation: splitting process.env. and property name across lines
      const target = 'const adminPass: string = opts.adminPass ?? process.env.FLAIR_ADMIN_PASS ?? "";';
      const mutated = original.replace(
        target,
        'const adminPass: string = opts.adminPass ?? process.env.\n        FLAIR_ADMIN_PASS ?? "";'
      );
      expect(mutated).not.toBe(original);
      const violations = scanFileLines("commands/agent.ts", mutated, ALLOWED_READS);
      expect(violations.length).toBeGreaterThanOrEqual(1);
      expect(violations.some((v) => v.message?.includes("Unexpected ambient read") || v.message?.includes("occurred 1 time(s)") || v.message?.includes("authorized"))).toBe(true);
    });

    test("scanner goes red on parenthesized receiver: (process.env).FLAIR_ADMIN_PASS", () => {
      const original = readFileSync(join(SRC_DIR, "commands", "agent.ts"), "utf-8");
      expect(scanFileLines("commands/agent.ts", original, ALLOWED_READS)).toEqual([]);

      const mutated = original.replace(
        "opts.adminPass ?? envAdminPass() ?? \"\"",
        "opts.adminPass || (process.env).FLAIR_ADMIN_PASS || \"\""
      );
      expect(mutated).not.toBe(original);
      const violations = scanFileLines("commands/agent.ts", mutated, ALLOWED_READS);
      expect(violations.length).toBeGreaterThanOrEqual(1);
      expect(violations.some((v) => v.text.includes("(process.env).FLAIR_ADMIN_PASS"))).toBe(true);
    });

    test("scanner goes red on type-asserted receiver with bracket access: (process.env as NodeJS.ProcessEnv)[\"HDB_ADMIN_PASSWORD\"]", () => {
      const original = readFileSync(join(SRC_DIR, "commands", "agent.ts"), "utf-8");
      expect(scanFileLines("commands/agent.ts", original, ALLOWED_READS)).toEqual([]);

      const mutated = original.replace(
        "opts.adminPass ?? envAdminPass() ?? \"\"",
        'opts.adminPass || (process.env as NodeJS.ProcessEnv)["HDB_ADMIN_PASSWORD"] || ""'
      );
      expect(mutated).not.toBe(original);
      const violations = scanFileLines("commands/agent.ts", mutated, ALLOWED_READS);
      expect(violations.length).toBeGreaterThanOrEqual(1);
      expect(violations.some((v) => v.text.includes("HDB_ADMIN_PASSWORD"))).toBe(true);
    });

    test("replacing an allowed read with bracket access and putting old expression in same-line comment fails", () => {
      const original = readFileSync(join(SRC_DIR, "commands", "agent.ts"), "utf-8");
      expect(scanFileLines("commands/agent.ts", original, ALLOWED_READS)).toEqual([]);

      const target = 'const adminPass: string = opts.adminPass ?? process.env.FLAIR_ADMIN_PASS ?? "";';
      const mutated = original.replace(
        target,
        'const adminPass: string = opts.adminPass ?? process.env["FLAIR_ADMIN_PASS"] ?? ""; // const adminPass: string = opts.adminPass ?? process.env.FLAIR_ADMIN_PASS ?? "";'
      );
      expect(mutated).not.toBe(original);
      const violations = scanFileLines("commands/agent.ts", mutated, ALLOWED_READS);
      expect(violations.length).toBeGreaterThanOrEqual(1);
      expect(violations.some((v) => v.message?.includes("Unexpected ambient read") || v.message?.includes("authorized"))).toBe(true);
    });

    test("refuses a redistribution that keeps the total but breaks per-entry counts", () => {
      const allowlist: AllowedRead[] = [
        {
          file: "commands/custom.ts",
          pattern: /process\.env\.FLAIR_ADMIN_PASS/,
          reads: 1,
          reason: "fixture entry one allows one FLAIR_ADMIN_PASS read",
        },
        {
          file: "commands/custom.ts",
          pattern: /process\.env\.HDB_ADMIN_PASSWORD/,
          reads: 1,
          reason: "fixture entry two allows one HDB_ADMIN_PASSWORD read",
        },
      ];

      const baseline = `
        const first = process.env.FLAIR_ADMIN_PASS;
        const second = process.env.HDB_ADMIN_PASSWORD;
      `;
      expect(scanFileLines("commands/custom.ts", baseline, allowlist)).toEqual([]);

      // Same total read count (two) and every read matches an entry's pattern, but the
      // second entry's read moved onto the first entry's pattern.
      const redistributed = `
        const first = process.env.FLAIR_ADMIN_PASS;
        const second = process.env.FLAIR_ADMIN_PASS;
      `;
      const violations = scanFileLines("commands/custom.ts", redistributed, allowlist);

      expect(violations).toHaveLength(2);
      expect(violations.map((v) => v.message)).toEqual(
        expect.arrayContaining([
          "Allowlist pattern (fixture entry one allows one FLAIR_ADMIN_PASS read) authorized 2 read(s) in AST; expected exactly 1.",
          "Allowlist pattern (fixture entry two allows one HDB_ADMIN_PASSWORD read) authorized 0 read(s) in AST; expected exactly 1.",
        ])
      );
      expect(violations.some((v) => v.message?.includes("in syntax tree"))).toBe(false);
      expect(violations.some((v) => v.message?.includes("Unexpected ambient read"))).toBe(false);
    });
  });
});
