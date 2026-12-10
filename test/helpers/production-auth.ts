/**
 * The authentication configuration `flair init` pins on the launch inputs it
 * newly generates (the direct-spawn environment and a newly written plist),
 * and the checks that keep those inputs equal to that block. An
 * already-adopted plist keeps its environment entries, and the launchd service
 * environment is not covered; both are deferred.
 *
 * repoInitAuthentication() checks init's launch sites in source
 * (initLaunchSiteFindings), builds both launches with the builders they use,
 * the direct one from a hostile base environment (initLaunchInputs), and
 * requires each launch to carry the block in two copies that agree,
 * HARPER_SET_CONFIG and one AUTHENTICATION_<KEY> variable per key, with no
 * other authentication input in those generated launch inputs
 * (launchAuthentication).
 *
 * initLaunchSiteFindings checks init.ts's rules A-D by token, not by symbol.
 * (A) Among the top-level static import, import-equals and export-from
 * declarations, and every dynamic import() call, the file has exactly one
 * node:child_process import, `import { spawn } from "node:child_process"`,
 * with one named specifier, no rename and no type-only form; a bare
 * child_process import, any other import or re-export of node:child_process,
 * and any import or re-export of node:worker_threads, worker_threads,
 * node:module or module is a finding. (B) Every identifier whose text is
 * `spawn`, other than that import specifier, is the direct callee of a
 * non-optional call with exactly three arguments, none spread, the second
 * argument (an array literal) and the third (an object literal without a
 * spread); every other `spawn` token is a finding. (C) No identifier, string
 * literal or no-substitution template literal may read require, Bun, exec,
 * execSync, execFile, execFileSync, fork, spawnSync, createRequire or
 * getBuiltinModule, and no string literal or no-substitution template literal
 * outside the import in A may contain child_process or worker_threads. (D)
 * Exactly one accepted call is the MCP smoke call. It checks the callee
 * names, the argument and property counts, each property's name and value
 * expression, and
 * the single leading `...process.env` spread; property order and quoted or
 * unquoted property names may vary, and type arguments are not checked. Only
 * that call is exempt from the check that argument 2's env is
 * buildInitDirectLaunch's.
 * The guard checks the launch sites in this file against an accidental
 * unauthenticated launch; it does not sandbox adversarial code.
 * The launchd HARPER_SET_CONFIG is initHarperSetConfig's string handed
 * unchanged to registerInitLaunchdService; in cli.ts, a use of `write` or of
 * writeInitLaunchdPlist's options other than a property read or an argument
 * its callee only reads, a buildLaunchdPlist setConfig other than
 * opts.setConfig, or a use of buildLaunchdPlist's result other than as a
 * const written unchanged by writeFileAtomic to opts.plistPath; in both, an
 * assignment, destructuring, for-in/for-of, delete, ++ or -- target among
 * those reads, also through parentheses or type assertions; a computed member
 * name, a spread after the member it reads or a duplicate of that member, in
 * an object literal it reads one member of; and a builder name declared other
 * than by its import (buildLaunchdPlist: by its own declaration in cli.ts).
 * The tests that build and write the real launches carry the behaviour claim.
 *
 * `withProductionAuth` layers the same block on the shared test Harper, and
 * `assertProductionAuth` compares the running instance's own configuration
 * with it.
 */

import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { buildLaunchdPlist } from "../../src/cli.ts";
import { buildInitDirectLaunch, initHarperSetConfig, type AuthValue, type Authentication } from "../../src/lib/init-launch-auth.js";
import { readPlistStructure } from "../../src/lib/service-repoint.js";
import type { HarperInstance } from "./harper-lifecycle";

export type { AuthValue, Authentication };

/** The `authentication` block `flair init` writes. */
export const PRODUCTION_AUTHENTICATION: Readonly<Authentication> = Object.freeze({ authorizeLocal: false, enableSessions: true });

/** The repository these helpers belong to. */
const HELPER_REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The files whose launch sites initLaunchSiteFindings checks, relative to the repository root. */
export const INIT_SOURCE = join("src", "commands", "init.ts");
export const CLI_SOURCE = join("src", "cli.ts");

export class ProductionAuthError extends Error {
  constructor(detail: string) {
    super(`production authentication check failed: ${detail}`);
    this.name = "ProductionAuthError";
  }
}

/**
 * Ambient variables that could change Harper's authentication outside the
 * layered block: Harper reads AUTHENTICATION_AUTHORIZELOCAL ahead of the
 * configuration, and DEV_MODE when no authorizeLocal is configured
 * (dist/security/auth.js:86-88).
 */
const AMBIENT_AUTH_OVERRIDES = ["AUTHENTICATION_AUTHORIZELOCAL", "AUTHENTICATION_ENABLESESSIONS", "DEV_MODE"] as const;

/** A startHarper serverEnv with the production authentication block layered on top. */
export function withProductionAuth(serverEnv: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  if (Object.prototype.hasOwnProperty.call(serverEnv, "HARPER_SET_CONFIG")) {
    throw new ProductionAuthError("the serverEnv already sets HARPER_SET_CONFIG; the production authentication block cannot be layered on it");
  }
  const layered: Record<string, string | undefined> = { ...serverEnv, HARPER_SET_CONFIG: JSON.stringify({ authentication: PRODUCTION_AUTHENTICATION }) };
  for (const name of AMBIENT_AUTH_OVERRIDES) layered[name] = undefined;
  return layered;
}

/** One `flair init` Harper launch: the configuration string and the environment it receives. */
export interface LaunchInputs {
  /** Human-readable launch path, named in failures. */
  path: string;
  /** The HARPER_SET_CONFIG value the launch site built. */
  setConfig: string;
  /** The environment handed to Harper. */
  env: Record<string, string | undefined>;
}

/** The authentication one launch carries, with the launch path. */
export interface LaunchedAuthentication {
  path: string;
  authentication: Authentication;
}

const OTHER_AUTHENTICATION_INPUTS: ReadonlySet<string> = new Set(["HARPER_SET_CONFIG", "HARPER_CONFIG", "HARPER_DEFAULT_CONFIG", "DEV_MODE"]);

/**
 * Whether the check counts `name` as an authentication input: AUTHENTICATION_*,
 * HARPER_SET_CONFIG, HARPER_CONFIG, HARPER_DEFAULT_CONFIG or DEV_MODE,
 * compared case-insensitively.
 */
export function isLaunchAuthenticationInput(name: string): boolean {
  const upper = name.toUpperCase();
  return upper.startsWith("AUTHENTICATION_") || OTHER_AUTHENTICATION_INPUTS.has(upper);
}

const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/**
 * The authentication block `launch` carries. Fails unless the environment's
 * HARPER_SET_CONFIG is `launch.setConfig`, that configuration is a JSON object
 * whose authentication object holds only strings, numbers, booleans or null,
 * each with an AUTHENTICATION_<KEY> variable equal to `String(value)`, and the
 * environment has no other authentication input.
 */
export function launchAuthentication(launch: LaunchInputs): Authentication {
  const at = launch.path;
  if (!hasOwn(launch.env, "HARPER_SET_CONFIG") || launch.env.HARPER_SET_CONFIG !== launch.setConfig) {
    throw new ProductionAuthError(`${at}: the environment's HARPER_SET_CONFIG is not the launch configuration`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(launch.setConfig);
  } catch {
    throw new ProductionAuthError(`${at}: HARPER_SET_CONFIG is not JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ProductionAuthError(`${at}: HARPER_SET_CONFIG is not an object`);
  }
  const block = (parsed as Record<string, unknown>).authentication;
  if (!block || typeof block !== "object" || Array.isArray(block)) {
    throw new ProductionAuthError(`${at}: HARPER_SET_CONFIG carries no authentication block`);
  }
  const pinned = new Set<string>(["HARPER_SET_CONFIG"]);
  const authentication: Authentication = {};
  for (const [key, value] of Object.entries(block as Record<string, unknown>)) {
    if (value !== null && typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      throw new ProductionAuthError(`${at}: authentication.${key} is not a string, number, boolean or null`);
    }
    const name = `AUTHENTICATION_${key.toUpperCase()}`;
    if (!hasOwn(launch.env, name) || launch.env[name] === undefined) {
      throw new ProductionAuthError(`${at}: authentication.${key} has no ${name} in the environment`);
    }
    if (launch.env[name] !== String(value)) {
      throw new ProductionAuthError(`${at}: ${name} is ${JSON.stringify(launch.env[name])}, authentication.${key} is ${JSON.stringify(value)}`);
    }
    pinned.add(name);
    authentication[key] = value;
  }
  const others = Object.keys(launch.env).filter((name) => isLaunchAuthenticationInput(name) && !pinned.has(name));
  if (others.length > 0) {
    throw new ProductionAuthError(`${at}: the environment also carries ${others.sort().join(", ")}`);
  }
  return authentication;
}

/**
 * Fails, naming the launch path, unless every launch passes
 * launchAuthentication and carries exactly `PRODUCTION_AUTHENTICATION`.
 */
export function assertLaunchAuthentication(launches: LaunchInputs[]): LaunchedAuthentication[] {
  return launches.map((launch) => {
    const authentication = launchAuthentication(launch);
    const diffs = authenticationDiffs(PRODUCTION_AUTHENTICATION, authentication, `${launch.path} carries`, true);
    if (diffs.length > 0) throw new ProductionAuthError(`${launch.path}: ${diffs.join("; ")}`);
    return { path: launch.path, authentication };
  });
}

/**
 * Variables whose values no direct-spawn launch in this fixture may pass on
 * to Harper; initLaunchInputs builds the direct launch on top of them. The
 * launchd service's inherited environment is out of scope.
 */
export const HOSTILE_LAUNCH_ENV: Readonly<Record<string, string>> = Object.freeze({
  AUTHENTICATION_AUTHORIZELOCAL: "true",
  authentication_authorizeLocal: "true",
  AUTHENTICATION_ENABLESESSIONS: "false",
  AUTHENTICATION_CACHETTL: "1",
  HARPER_SET_CONFIG: JSON.stringify({ authentication: { authorizeLocal: true } }),
  harper_set_config: JSON.stringify({ authentication: { authorizeLocal: true } }),
  HARPER_CONFIG: JSON.stringify({ authentication: { authorizeLocal: true } }),
  HARPER_DEFAULT_CONFIG: JSON.stringify({ authentication: { authorizeLocal: true } }),
  DEV_MODE: "true",
});

/** A launch configuration that carries its own authentication entry, which the builders must replace. */
const HOSTILE_CONFIG = Object.freeze({
  rootPath: "/tmp/flair-s0",
  localStudio: { enabled: false },
  authentication: { authorizeLocal: true, enableSessions: false },
});

/** The EnvironmentVariables dict of a plist, read structurally. */
export function plistEnvironment(xml: string): Record<string, string> {
  const parsed = readPlistStructure(xml);
  if ("problem" in parsed) throw new ProductionAuthError(`the launchd plist is not readable: ${parsed.problem}`);
  const dict = parsed.top.get("EnvironmentVariables");
  if (!dict || dict.t !== "dict") throw new ProductionAuthError("the launchd plist carries no EnvironmentVariables dict");
  const env: Record<string, string> = Object.create(null);
  for (const [name, value] of dict.entries) {
    if (value.t !== "string") throw new ProductionAuthError(`the launchd plist's ${name} is not a string`);
    Object.defineProperty(env, name, { value: value.v, enumerable: true, writable: true, configurable: true });
  }
  return env;
}

/**
 * Both launches, built with the builders init's launches use: the direct
 * spawn from buildInitDirectLaunch over the process environment plus
 * HOSTILE_LAUNCH_ENV, and the launchd service from the plist buildLaunchdPlist
 * returns for initHarperSetConfig's string.
 */
export function initLaunchInputs(): LaunchInputs[] {
  const direct = buildInitDirectLaunch({ config: { ...HOSTILE_CONFIG }, env: { ...process.env, ...HOSTILE_LAUNCH_ENV } });
  const setConfig = initHarperSetConfig({ ...HOSTILE_CONFIG });
  const plist = buildLaunchdPlist({
    label: "ai.example.flair-s0",
    execPath: "/usr/local/bin/node",
    harperBinPath: "/opt/flair-s0/node_modules/harper/dist/bin/harper.js",
    workingDirectory: "/opt/flair-s0",
    dataDir: "/tmp/flair-s0",
    modelsDir: "/tmp/flair-s0/models",
    setConfig,
    adminUser: "admin",
    httpPort: "127.0.0.1:19926",
    opsNetworkPort: "127.0.0.1:19925",
    passFile: {
      launcher: "/opt/flair-s0/templates/launchd/start-flair-with-admin-pass.sh",
      adminPassFile: "/tmp/flair-s0-home/admin-pass",
      home: "/tmp/flair-s0-home",
      path: "/usr/bin:/bin",
    },
  });
  return [
    { path: "the direct spawn", setConfig: direct.setConfig, env: direct.env },
    { path: "the launchd service", setConfig, env: plistEnvironment(plist) },
  ];
}

// ─── launch-site guard ───────────────────────────────────────────────────

interface Parsed {
  file: string;
  sf: ts.SourceFile;
  checker: ts.TypeChecker;
}

function parse(file: string, source: string): Parsed {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const options: ts.CompilerOptions = { noLib: true, noResolve: true, types: [] };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (name) => (name === file ? sf : undefined);
  const program = ts.createProgram({ rootNames: [file], options, host });
  return { file, sf, checker: program.getTypeChecker() };
}

const at = (p: Parsed, n: ts.Node): string => `${p.file}:${p.sf.getLineAndCharacterOfPosition(n.getStart(p.sf)).line + 1}`;

const nameText = (n: ts.PropertyName | ts.BindingName): string | undefined =>
  ts.isIdentifier(n) || ts.isStringLiteral(n) ? n.text : undefined;

function walk(n: ts.Node, visit: (n: ts.Node) => void): void {
  visit(n);
  ts.forEachChild(n, (c) => walk(c, visit));
}

/** Every call in `scope` whose callee is the bare identifier `name`. */
function callsTo(scope: ts.Node, name: string): ts.CallExpression[] {
  const out: ts.CallExpression[] = [];
  walk(scope, (n) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === name) out.push(n);
  });
  return out;
}

function symbolAt(p: Parsed, id: ts.Identifier): ts.Symbol | undefined {
  if (ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id) return p.checker.getShorthandAssignmentValueSymbol(id.parent);
  return p.checker.getSymbolAtLocation(id);
}

/** Every identifier, other than `decl` itself, that resolves to the binding `decl` declares. */
function referencesTo(p: Parsed, decl: ts.Identifier): ts.Identifier[] {
  const symbol = p.checker.getSymbolAtLocation(decl);
  const out: ts.Identifier[] = [];
  if (!symbol) return out;
  walk(p.sf, (n) => {
    if (ts.isIdentifier(n) && n !== decl && n.text === decl.text && symbolAt(p, n) === symbol) out.push(n);
  });
  return out;
}

/** The identifier a `const` declaration binds `expr` to, when `expr` is that declaration's whole initializer. */
function constBinding(expr: ts.Node): ts.Identifier | undefined {
  const d = expr.parent;
  if (!ts.isVariableDeclaration(d) || d.initializer !== expr || !ts.isIdentifier(d.name)) return undefined;
  return ts.getCombinedNodeFlags(d) & ts.NodeFlags.Const ? d.name : undefined;
}

/** `n`, walked up through the parentheses, type assertions, non-null assertions and `satisfies` expressions around it. */
function unwrapped(n: ts.Node): ts.Node {
  let cur = n;
  while (ts.isParenthesizedExpression(cur.parent) || ts.isAsExpression(cur.parent) || ts.isTypeAssertionExpression(cur.parent) ||
    ts.isNonNullExpression(cur.parent) || ts.isSatisfiesExpression(cur.parent)) cur = cur.parent;
  return cur;
}

/**
 * Whether `access` (a property access) is only read: neither it nor a
 * destructuring pattern holding it is the left of an assignment operator or
 * the initializer of a for-in/for-of, and it is not the operand of delete, ++
 * or --. The walk up from `access` passes through unwrapped()'s wrappers, and
 * through object and array literals by their property values, shorthand
 * names and spread elements.
 */
function isRead(access: ts.Node): boolean {
  let cur = unwrapped(access);
  for (;;) {
    const parent = cur.parent;
    if (ts.isBinaryExpression(parent)) {
      return !(parent.left === cur && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment);
    }
    if (ts.isForInStatement(parent) || ts.isForOfStatement(parent)) return parent.initializer !== cur;
    if (ts.isDeleteExpression(parent)) return false;
    if (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) {
      return parent.operator !== ts.SyntaxKind.PlusPlusToken && parent.operator !== ts.SyntaxKind.MinusMinusToken;
    }
    if ((ts.isPropertyAssignment(parent) && parent.initializer === cur) || (ts.isShorthandPropertyAssignment(parent) && parent.name === cur) ||
      ts.isSpreadAssignment(parent) || ts.isSpreadElement(parent)) {
      cur = parent;
    } else if (ts.isObjectLiteralExpression(parent) || ts.isArrayLiteralExpression(parent)) {
      cur = unwrapped(parent);
    } else {
      return true;
    }
  }
}

/**
 * The value expression of the object member `prop` names. Undefined unless
 * every member name is an identifier or string literal, `prop` names exactly
 * one member, that member is a plain or shorthand property, and no spread
 * follows it.
 */
function memberValue(o: ts.ObjectLiteralExpression, prop: string): ts.Expression | undefined {
  if (o.properties.some((m) => m.name !== undefined && nameText(m.name) === undefined)) return undefined;
  const members = o.properties.filter((m) => m.name !== undefined && nameText(m.name) === prop);
  if (members.length !== 1) return undefined;
  const m = members[0];
  if (o.properties.slice(o.properties.indexOf(m) + 1).some(ts.isSpreadAssignment)) return undefined;
  if (ts.isPropertyAssignment(m)) return m.initializer;
  if (ts.isShorthandPropertyAssignment(m)) return m.name;
  return undefined;
}

/** Whether `e` is a direct, non-optional call to the bare identifier `name`. */
function isDirectCall(e: ts.Expression | undefined, name: string): boolean {
  return e !== undefined && ts.isCallExpression(e) && !e.questionDotToken && ts.isIdentifier(e.expression) && e.expression.text === name;
}

/** The object literal `value` is the `prop` member of, when memberValue of that literal and `prop` is `value`. */
function memberOf(value: ts.Node, prop: string): ts.ObjectLiteralExpression | undefined {
  const m = value.parent;
  const o = ts.isPropertyAssignment(m) || ts.isShorthandPropertyAssignment(m) ? m.parent : undefined;
  return o && memberValue(o, prop) === value ? o : undefined;
}

/** Every identifier in `p` that is the name a function, class, variable, parameter, binding element, import, enum or namespace declares. */
function declaredNames(p: Parsed, name: string): ts.Identifier[] {
  const out: ts.Identifier[] = [];
  walk(p.sf, (n) => {
    const d = n.parent;
    if (!ts.isIdentifier(n) || n.text !== name || !d) return;
    if ((ts.isFunctionDeclaration(d) || ts.isFunctionExpression(d) || ts.isClassDeclaration(d) || ts.isClassExpression(d) ||
      ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d) || ts.isImportSpecifier(d) || ts.isImportClause(d) ||
      ts.isNamespaceImport(d) || ts.isImportEqualsDeclaration(d) || ts.isEnumDeclaration(d) || ts.isModuleDeclaration(d)) && d.name === n) out.push(n);
  });
  return out;
}

/**
 * A finding unless the one declaredNames() hit for `name` in `p` is a named
 * import from `from`, without an alias, or, when `from` is undefined, a
 * top-level function declaration with a body.
 */
function builderBindingFindings(p: Parsed, name: string, from: string | undefined): string[] {
  const binder = from === undefined ? "its one top-level function declaration" : `its import from ${from}`;
  const decls = declaredNames(p, name);
  const decl = decls.length === 1 ? decls[0].parent : undefined;
  const bound = decl !== undefined && (from === undefined
    ? ts.isFunctionDeclaration(decl) && decl.parent === p.sf && decl.body !== undefined
    : ts.isImportSpecifier(decl) && !decl.propertyName && ts.isStringLiteral(decl.parent.parent.parent.moduleSpecifier) &&
      decl.parent.parent.parent.moduleSpecifier.text === from);
  return bound ? [] : [`${p.file}: ${name} is not declared only by ${binder} (${decls.length} declarations)`];
}

/** The module names rule A refuses to see imported or re-exported. */
const FORBIDDEN_LAUNCH_MODULES: ReadonlySet<string> = new Set(["node:worker_threads", "worker_threads", "node:module", "module"]);

/** The identifier and string-literal texts rule C refuses. */
const BANNED_NAMES: ReadonlySet<string> = new Set([
  "require", "Bun", "exec", "execSync", "execFile", "execFileSync", "fork", "spawnSync", "createRequire", "getBuiltinModule",
]);

/** The module names that provide the launch function. */
const CHILD_PROCESS_MODULES: ReadonlySet<string> = new Set(["node:child_process", "child_process"]);

/** Rule A's result: its findings and the candidate `spawn` import specifier, possibly with findings. */
interface ImportShape {
  findings: string[];
  /** The candidate `spawn` specifier of the node:child_process import, possibly with findings. */
  spawnSpecifier?: ts.Identifier;
  /** The module specifier of that import, which rule C exempts. */
  moduleSpecifier?: ts.StringLiteral;
}

/**
 * Rule A: among top-level static import, import-equals and export-from declarations, and every dynamic import() call, the
 * file has exactly one `import { spawn } from "node:child_process"`, with one named specifier, no rename and no
 * type-only form, and no import or re-export of node:worker_threads, worker_threads, node:module or module.
 */
function importShapeFindings(p: Parsed): ImportShape {
  const findings: string[] = [];
  let childProcessImports = 0;
  let spawnSpecifier: ts.Identifier | undefined;
  let moduleSpecifier: ts.StringLiteral | undefined;
  for (const statement of p.sf.statements) {
    if (ts.isImportDeclaration(statement)) {
      const specifier = statement.moduleSpecifier;
      const from = ts.isStringLiteral(specifier) ? specifier.text : "";
      if (FORBIDDEN_LAUNCH_MODULES.has(from)) {
        findings.push(`${at(p, statement)}: an import of "${from}"`);
        continue;
      }
      if (!CHILD_PROCESS_MODULES.has(from)) continue;
      childProcessImports++;
      if (from === "child_process") findings.push(`${at(p, statement)}: a bare "child_process" import`);
      moduleSpecifier = ts.isStringLiteral(specifier) ? specifier : undefined;
      const clause = statement.importClause;
      if (!clause) {
        findings.push(`${at(p, statement)}: an import of "${from}" without an import clause`);
        continue;
      }
      if (clause.isTypeOnly) findings.push(`${at(p, clause)}: a type-only import of "${from}"`);
      if (clause.name) findings.push(`${at(p, clause.name)}: a default import of "${from}"`);
      const named = clause.namedBindings;
      if (named && ts.isNamespaceImport(named)) {
        findings.push(`${at(p, named)}: a namespace import of "${from}"`);
      } else if (named && ts.isNamedImports(named)) {
        if (named.elements.length === 0) findings.push(`${at(p, named)}: an import of "${from}" with no specifier`);
        const extra = named.elements.map((element) => (element.propertyName ?? element.name).text).filter((text) => text !== "spawn");
        if (extra.length > 0) findings.push(`${at(p, named)}: an extra specifier (${extra.join(", ")}) in the "${from}" import`);
        for (const element of named.elements) {
          if (element.propertyName) findings.push(`${at(p, element)}: a renamed import of "${from}" (${element.propertyName.text} as ${element.name.text})`);
          if (element.isTypeOnly) findings.push(`${at(p, element)}: a type-only specifier in the "${from}" import`);
          if (!element.propertyName && !element.isTypeOnly && element.name.text === "spawn") {
            if (spawnSpecifier) findings.push(`${at(p, element)}: a second "spawn" specifier of "${from}"`);
            else spawnSpecifier = element.name;
          }
        }
      }
    } else if (ts.isImportEqualsDeclaration(statement) && ts.isExternalModuleReference(statement.moduleReference)) {
      const reference = statement.moduleReference.expression;
      const from = reference && ts.isStringLiteral(reference) ? reference.text : "";
      if (FORBIDDEN_LAUNCH_MODULES.has(from)) findings.push(`${at(p, statement)}: an import-equals declaration of "${from}"`);
      if (CHILD_PROCESS_MODULES.has(from)) {
        childProcessImports++;
        findings.push(`${at(p, statement)}: an import-equals declaration of "${from}"`);
      }
    } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
      const from = statement.moduleSpecifier.text;
      if (FORBIDDEN_LAUNCH_MODULES.has(from)) {
        findings.push(`${at(p, statement)}: a re-export of "${from}"`);
      } else if (CHILD_PROCESS_MODULES.has(from)) {
        findings.push(!statement.exportClause || ts.isNamespaceExport(statement.exportClause)
          ? `${at(p, statement)}: an export * from "${from}"`
          : `${at(p, statement)}: an export ... from "${from}"`);
      }
    }
  }
  walk(p.sf, (n) => {
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
      findings.push(`${at(p, n)}: a dynamic import() call`);
    }
  });
  if (childProcessImports !== 1) findings.push(`${p.file}: the file imports node:child_process ${childProcessImports} times, not one`);
  return childProcessImports === 1 ? { findings, spawnSpecifier, moduleSpecifier } : { findings };
}

/**
 * Rule B: every identifier whose text is `spawn`, other than that import specifier, is the direct callee of a non-optional
 * call with exactly three arguments, none spread, the second argument (an array literal) and the third (an object literal
 * without a spread).
 */
function spawnTokenFindings(p: Parsed, spawnSpecifier: ts.Identifier | undefined): { findings: string[]; calls: ts.CallExpression[] } {
  const findings: string[] = [];
  const calls: ts.CallExpression[] = [];
  walk(p.sf, (n) => {
    if (!ts.isIdentifier(n) || n.text !== "spawn" || n === spawnSpecifier) return;
    const parent = n.parent;
    if ((ts.isPropertyAccessExpression(parent) && parent.name === n) || (ts.isPropertyAssignment(parent) && parent.name === n)) {
      findings.push(`${at(p, n)}: spawn used as a property name`);
      return;
    }
    if (ts.isShorthandPropertyAssignment(parent) && parent.name === n) {
      findings.push(`${at(p, n)}: spawn used in shorthand property syntax`);
      return;
    }
    if (!ts.isCallExpression(parent) || parent.expression !== n) {
      findings.push(`${at(p, n)}: spawn used other than as the direct callee of a call (${ts.SyntaxKind[parent.kind]})`);
      return;
    }
    if (parent.questionDotToken) {
      findings.push(`${at(p, n)}: an optional spawn call`);
      return;
    }
    const count = parent.arguments.length;
    if (count !== 3) {
      findings.push(`${at(p, n)}: a spawn call with ${count} arguments, not three`);
      return;
    }
    if (parent.arguments.some(ts.isSpreadElement)) {
      findings.push(`${at(p, n)}: a spawn call with a spread argument`);
      return;
    }
    const args = parent.arguments[1];
    const options = parent.arguments[2];
    if (!ts.isArrayLiteralExpression(args)) {
      findings.push(`${at(p, n)}: a spawn call whose argument 1 is not an array literal`);
      return;
    }
    if (!ts.isObjectLiteralExpression(options)) {
      findings.push(`${at(p, n)}: a spawn call whose argument 2 is not an object literal`);
      return;
    }
    if (options.properties.some(ts.isSpreadAssignment)) {
      findings.push(`${at(p, n)}: options carry a top-level spread`);
      return;
    }
    calls.push(parent);
  });
  return { findings, calls };
}

/**
 * Rule C: no identifier, string literal or no-substitution template literal is one of require, Bun, exec, execSync,
 * execFile, execFileSync, fork, spawnSync, createRequire or getBuiltinModule; no string literal or no-substitution
 * template literal outside the import in A contains child_process or worker_threads. A template with substitutions is
 * not evaluated.
 */
function bannedNameFindings(p: Parsed, allowedImport: ts.StringLiteral | undefined): string[] {
  const findings: string[] = [];
  walk(p.sf, (n) => {
    if (ts.isIdentifier(n)) {
      if (BANNED_NAMES.has(n.text)) findings.push(`${at(p, n)}: the banned name ${n.text}`);
      return;
    }
    if (!(ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) || n === allowedImport) return;
    if (BANNED_NAMES.has(n.text)) {
      findings.push(`${at(p, n)}: the banned name ${JSON.stringify(n.text)}`);
    } else if (n.text.includes("child_process")) {
      findings.push(`${at(p, n)}: a string naming child_process`);
    } else if (n.text.includes("worker_threads")) {
      findings.push(`${at(p, n)}: a string naming worker_threads`);
    }
  });
  return findings;
}

/**
 * Rule D: `call` is the MCP smoke call when it is `spawn("npx", ["-y", mcpServerSpec()], { env: { ...process.env,
 * FLAIR_AGENT_ID: agentId, FLAIR_URL: httpUrl }, stdio: ["pipe", "pipe", "pipe"] }). It checks the callee names, the
 * argument and property counts, each property's name and value expression, and the single leading `...process.env`
 * spread; property order and quoted or unquoted property names may vary, and type arguments are not checked.
 */
function isMcpSmokeCall(call: ts.CallExpression): boolean {
  if (!ts.isIdentifier(call.expression) || call.expression.text !== "spawn") return false;
  if (call.questionDotToken || call.arguments.length !== 3) return false;
  const [command, args, options] = call.arguments;
  if (!ts.isStringLiteral(command) || command.text !== "npx") return false;
  if (!ts.isArrayLiteralExpression(args) || args.elements.length !== 2) return false;
  const [flag, spec] = args.elements;
  if (!ts.isStringLiteral(flag) || flag.text !== "-y") return false;
  if (!ts.isCallExpression(spec) || spec.questionDotToken || !ts.isIdentifier(spec.expression) || spec.expression.text !== "mcpServerSpec" ||
    spec.arguments.length !== 0) return false;
  if (!ts.isObjectLiteralExpression(options) || options.properties.length !== 2 || options.properties.some(ts.isSpreadAssignment)) return false;
  const env = memberValue(options, "env");
  const stdio = memberValue(options, "stdio");
  if (!env || !ts.isObjectLiteralExpression(env) || env.properties.length !== 3) return false;
  const spreads = env.properties.filter(ts.isSpreadAssignment);
  if (spreads.length !== 1) return false;
  const spread = spreads[0];
  if (env.properties[0] !== spread) return false;
  if (!ts.isPropertyAccessExpression(spread.expression) || spread.expression.questionDotToken ||
    spread.expression.name.text !== "env" || !ts.isIdentifier(spread.expression.expression) ||
    spread.expression.expression.text !== "process") return false;
  const wanted = new Map<string, string>([["FLAIR_AGENT_ID", "agentId"], ["FLAIR_URL", "httpUrl"]]);
  const seen = new Set<string>();
  for (const member of env.properties) {
    if (ts.isSpreadAssignment(member)) continue;
    if (!ts.isPropertyAssignment(member)) return false;
    const name = nameText(member.name);
    const value = name === undefined ? undefined : wanted.get(name);
    if (value === undefined || seen.has(name!) || !ts.isIdentifier(member.initializer) || member.initializer.text !== value) return false;
    seen.add(name!);
  }
  if (seen.size !== 2) return false;
  return !!stdio && ts.isArrayLiteralExpression(stdio) && stdio.elements.length === 3 &&
    stdio.elements.every((e) => ts.isStringLiteral(e) && e.text === "pipe");
}

/** Every identifier in `p` whose text is `name`. */
function identifiersNamed(p: Parsed, name: string): ts.Identifier[] {
  const out: ts.Identifier[] = [];
  walk(p.sf, (n) => {
    if (ts.isIdentifier(n) && n.text === name) out.push(n);
  });
  return out;
}

/**
 * init.ts: rules A-D, and every accepted `spawn` call except the one MCP smoke call takes buildInitDirectLaunch's
 * environment as argument 2's `env`, directly or spread into one object with no authentication input added.
 */
function launchFindings(p: Parsed): string[] {
  const shape = importShapeFindings(p);
  const spawns = spawnTokenFindings(p, shape.spawnSpecifier);
  const findings = [...shape.findings, ...spawns.findings, ...bannedNameFindings(p, shape.moduleSpecifier)];

  const builds = callsTo(p.sf, "buildInitDirectLaunch");
  if (builds.length !== 1) return [...findings, `${p.file}: buildInitDirectLaunch is called ${builds.length} times, not once`];
  const build = builds[0];
  const arg = build.arguments[0];
  const argNames = arg && ts.isObjectLiteralExpression(arg)
    ? arg.properties.map((m) => (ts.isPropertyAssignment(m) || ts.isShorthandPropertyAssignment(m) ? nameText(m.name) : undefined))
    : undefined;
  if (build.arguments.length !== 1 || !argNames || argNames.length !== 2 || !argNames.includes("config") || !argNames.includes("env")) {
    findings.push(`${at(p, build)}: buildInitDirectLaunch is not called with exactly { config, env }`);
  }
  if (arg && ts.isObjectLiteralExpression(arg)) {
    if (!isDirectCall(memberValue(arg, "config"), "buildInitDirectConfig")) {
      findings.push(`${at(p, build)}: the direct launch's config is not a direct call to buildInitDirectConfig`);
    }
    if (!isDirectCall(memberValue(arg, "env"), "buildInitDirectEnv")) {
      findings.push(`${at(p, build)}: the direct launch's env is not a direct call to buildInitDirectEnv`);
    }
  }
  const launch = constBinding(build);
  if (!launch) return [...findings, `${at(p, build)}: buildInitDirectLaunch's result is not bound to a const`];

  const isLaunchEnv = (e: ts.Expression): boolean =>
    ts.isPropertyAccessExpression(e) && e.name.text === "env" && ts.isIdentifier(e.expression) && e.expression.text === launch.text;
  /** `{ ...launch.env, NAME: value, ... }` whose other members name no authentication input. */
  const isDerivedEnv = (e: ts.Expression): boolean =>
    ts.isObjectLiteralExpression(e) &&
    e.properties.filter(ts.isSpreadAssignment).length === 1 &&
    e.properties.every((m) =>
      ts.isSpreadAssignment(m)
        ? isLaunchEnv(m.expression)
        : (ts.isPropertyAssignment(m) || ts.isShorthandPropertyAssignment(m)) && nameText(m.name) !== undefined && !isLaunchAuthenticationInput(nameText(m.name)!));
  /** The accepted call whose third argument's `env` is `value`. */
  const acceptedWithEnv = (value: ts.Node): ts.CallExpression | undefined =>
    spawns.calls.find((call) => {
      const options = call.arguments[2];
      return ts.isObjectLiteralExpression(options) && memberValue(options, "env") === value;
    });

  // Every use of the launch is "launch.env", given to an accepted call directly or spread into one object with no authentication input added.
  for (const ref of identifiersNamed(p, launch.text)) {
    if (ref === launch) continue;
    const access = ref.parent;
    if (!ts.isPropertyAccessExpression(access) || access.expression !== ref || access.name.text !== "env" || !isRead(access)) {
      findings.push(`${at(p, ref)}: the direct launch is used other than as launch.env`);
      continue;
    }
    if (acceptedWithEnv(access)) continue;
    const derived = access.parent;
    if (ts.isSpreadAssignment(derived) && isDerivedEnv(derived.parent)) {
      const obj = derived.parent;
      if (acceptedWithEnv(obj)) continue;
      const alias = constBinding(obj);
      if (alias) {
        const aliasRefs = identifiersNamed(p, alias.text);
        for (const r of aliasRefs) {
          if (r !== alias && !acceptedWithEnv(r)) findings.push(`${at(p, r)}: ${alias.text} is used other than as a spawn environment`);
        }
        if (aliasRefs.length > 1) continue;
      }
    }
    findings.push(`${at(p, access)}: launch.env is used other than as a spawn environment`);
  }

  // Exactly one accepted call matches the MCP smoke call in full; only that call is exempt from the environment check.
  const smoke = spawns.calls.filter(isMcpSmokeCall);
  const exempt = smoke.length === 1 ? smoke[0] : undefined;
  if (smoke.length !== 1) findings.push(`${p.file}: the MCP smoke call (spawn("npx", ...)) occurs ${smoke.length} times, not once`);

  for (const call of spawns.calls) {
    if (call === exempt) continue;
    const options = call.arguments[2] as ts.ObjectLiteralExpression;
    const env = memberValue(options, "env");
    let ok = env !== undefined && (isLaunchEnv(env) || isDerivedEnv(env));
    if (!ok && env !== undefined && ts.isIdentifier(env)) {
      const decl = symbolAt(p, env)?.valueDeclaration;
      ok = decl !== undefined && ts.isVariableDeclaration(decl) && decl.initializer !== undefined && isDerivedEnv(decl.initializer);
    }
    if (!ok) findings.push(`${at(p, call)}: a spawn whose environment is not the direct launch environment`);
  }
  return findings;
}

/** Whether `fn` is `(...args) { return <expression>.<name>(...args); }`. */
function forwardsUnchanged(fn: ts.FunctionDeclaration, name: string): boolean {
  const rest = fn.parameters[0];
  const statement = fn.body?.statements[0];
  if (fn.parameters.length !== 1 || !rest.dotDotDotToken || !ts.isIdentifier(rest.name) || fn.body?.statements.length !== 1) return false;
  if (!statement || !ts.isReturnStatement(statement) || !statement.expression || !ts.isCallExpression(statement.expression)) return false;
  const call = statement.expression;
  const spread = call.arguments[0];
  return ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === name && call.arguments.length === 1 &&
    ts.isSpreadElement(spread) && ts.isIdentifier(spread.expression) && spread.expression.text === rest.name.text;
}

/** init.ts: the launchd HARPER_SET_CONFIG is initHarperSetConfig's string, handed unchanged to registerInitLaunchdService. */
function launchdSetConfigFindings(p: Parsed): string[] {
  const builds = callsTo(p.sf, "initHarperSetConfig");
  if (builds.length !== 1) return [`${p.file}: initHarperSetConfig is called ${builds.length} times, not once`];
  const registers = callsTo(p.sf, "registerInitLaunchdService");
  if (registers.length !== 1) return [`${p.file}: registerInitLaunchdService is called ${registers.length} times, not once`];
  const setConfig = constBinding(builds[0]);
  if (!setConfig || builds[0].arguments.length !== 1) return [`${at(p, builds[0])}: initHarperSetConfig's result is not bound to a const`];
  const findings: string[] = [];
  if (!isDirectCall(builds[0].arguments[0], "buildInitLaunchdConfig")) {
    findings.push(`${at(p, builds[0])}: initHarperSetConfig's argument is not a direct call to buildInitLaunchdConfig`);
  }
  const forwarder = functionNamed(p, "registerInitLaunchdService");
  if (forwarder && !forwardsUnchanged(forwarder, "registerInitLaunchdService")) {
    findings.push(`${at(p, forwarder)}: registerInitLaunchdService does not pass its arguments unchanged to cli.registerInitLaunchdService`);
  }
  const input = registers[0].arguments.length === 1 ? registers[0].arguments[0] : undefined;
  const write = input && ts.isObjectLiteralExpression(input) ? memberValue(input, "write") : undefined;
  const handed = write && ts.isObjectLiteralExpression(write) ? memberValue(write, "setConfig") : undefined;
  if (!handed || !ts.isIdentifier(handed) || symbolAt(p, handed) !== p.checker.getSymbolAtLocation(setConfig)) {
    findings.push(`${at(p, registers[0])}: registerInitLaunchdService's write.setConfig is not ${setConfig.text}`);
  }
  for (const ref of referencesTo(p, setConfig)) {
    if (ref !== handed) findings.push(`${at(p, ref)}: ${setConfig.text} is used other than as write.setConfig`);
  }
  return findings;
}

/** The function declaration `name` in `p`, when there is exactly one. */
function functionNamed(p: Parsed, name: string): ts.FunctionDeclaration | undefined {
  const found = p.sf.statements.filter((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === name && s.body !== undefined);
  return found.length === 1 ? found[0] : undefined;
}

/** Whether every use of the binding `id` reads one of its properties. */
function onlyReadsProperties(p: Parsed, id: ts.Identifier): boolean {
  return referencesTo(p, id).every((r) => ts.isPropertyAccessExpression(r.parent) && r.parent.expression === r && isRead(r.parent));
}

/** The function declaration a call reaches: one declared under the callee's name, or the one a parameter's default names. */
function calleeDeclaration(p: Parsed, call: ts.CallExpression): ts.FunctionDeclaration | undefined {
  if (!ts.isIdentifier(call.expression)) return undefined;
  let decl = symbolAt(p, call.expression)?.valueDeclaration;
  if (decl && ts.isParameter(decl) && decl.initializer && ts.isIdentifier(decl.initializer)) decl = symbolAt(p, decl.initializer)?.valueDeclaration;
  return decl && ts.isFunctionDeclaration(decl) && decl.body ? decl : undefined;
}

/**
 * Whether `ref`, a use of an object binding, reads a property other than
 * `prop`, or is a const destructuring with no rest element; a `prop` element
 * it destructures is pushed to `bindings`.
 */
function readsOrDestructures(ref: ts.Identifier, prop: string, bindings: ts.Identifier[]): boolean {
  const parent = ref.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === ref) return isRead(parent) && parent.name.text !== prop;
  if (!ts.isVariableDeclaration(parent) || parent.initializer !== ref || !ts.isObjectBindingPattern(parent.name) ||
    !(ts.getCombinedNodeFlags(parent) & ts.NodeFlags.Const)) return false;
  for (const el of parent.name.elements) {
    const key = el.propertyName ? nameText(el.propertyName) : ts.isIdentifier(el.name) ? el.name.text : undefined;
    if (el.dotDotDotToken || key === undefined) return false;
    if (key === prop) {
      if (!ts.isIdentifier(el.name)) return false;
      bindings.push(el.name);
    }
  }
  return true;
}

/**
 * Whether `ref` is an argument of a call, directly or as a shorthand member of
 * an object-literal argument, whose parameter in a function declared in `p`
 * only reads it.
 */
function passedReadOnly(p: Parsed, ref: ts.Identifier): boolean {
  const viaMember = ts.isShorthandPropertyAssignment(ref.parent) && ref.parent.name === ref;
  const arg = viaMember ? ref.parent.parent : ref;
  const call = arg.parent;
  if (!ts.isCallExpression(call)) return false;
  const index = call.arguments.indexOf(arg as ts.Expression);
  const param = index < 0 ? undefined : calleeDeclaration(p, call)?.parameters[index];
  if (!param || param.dotDotDotToken || !ts.isIdentifier(param.name)) return false;
  if (!viaMember) return onlyReadsProperties(p, param.name);
  const bindings: ts.Identifier[] = [];
  return referencesTo(p, param.name).every((r) => readsOrDestructures(r, ref.text, bindings)) && bindings.every((b) => onlyReadsProperties(p, b));
}

/**
 * cli.ts: registerInitLaunchdService gives its input's `write` to
 * writeInitLaunchdPlist and otherwise reads it or passes it to a callee that
 * only reads it, and writeInitLaunchdPlist gives `setConfig` from its options
 * to buildLaunchdPlist, only reads them, and writes buildLaunchdPlist's result
 * unchanged to their `plistPath`.
 */
function plistWriterFindings(p: Parsed): string[] {
  const writer = functionNamed(p, "writeInitLaunchdPlist");
  const register = functionNamed(p, "registerInitLaunchdService");
  if (!writer || !register) return [`${p.file}: writeInitLaunchdPlist or registerInitLaunchdService is not one function declaration`];
  const findings: string[] = [];

  const opts = writer.parameters[0]?.name;
  const plists = callsTo(writer, "buildLaunchdPlist");
  if (!opts || !ts.isIdentifier(opts) || plists.length !== 1) {
    return [`${at(p, writer)}: writeInitLaunchdPlist does not call buildLaunchdPlist once with an options parameter`];
  }
  const plistArg = plists[0].arguments[0];
  const handed = plistArg && ts.isObjectLiteralExpression(plistArg) ? memberValue(plistArg, "setConfig") : undefined;
  if (!handed || !ts.isPropertyAccessExpression(handed) || handed.name.text !== "setConfig" || !ts.isIdentifier(handed.expression) ||
    symbolAt(p, handed.expression) !== p.checker.getSymbolAtLocation(opts)) {
    findings.push(`${at(p, plists[0])}: buildLaunchdPlist's setConfig is not ${opts.text}.setConfig`);
  }
  if (!onlyReadsProperties(p, opts)) findings.push(`${at(p, writer)}: writeInitLaunchdPlist uses ${opts.text} other than to read its properties`);

  // buildLaunchdPlist's result is a const whose one use is writeFileAtomic's content argument for opts.plistPath.
  const plist = constBinding(plists[0]);
  const plistUses = plist ? referencesTo(p, plist) : [];
  const plistWrite = plistUses.length === 1 ? plistUses[0].parent : undefined;
  const target = plistWrite && ts.isCallExpression(plistWrite) ? plistWrite.arguments[0] : undefined;
  if (!plistWrite || !ts.isCallExpression(plistWrite) || !ts.isIdentifier(plistWrite.expression) || plistWrite.expression.text !== "writeFileAtomic" ||
    plistWrite.arguments[1] !== plistUses[0] || !target || !ts.isPropertyAccessExpression(target) || target.name.text !== "plistPath" ||
    !ts.isIdentifier(target.expression) || symbolAt(p, target.expression) !== p.checker.getSymbolAtLocation(opts)) {
    findings.push(`${at(p, plists[0])}: buildLaunchdPlist's result is not a const written unchanged by writeFileAtomic(${opts.text}.plistPath, ...)`);
  }

  const input = register.parameters[0]?.name;
  const writes: ts.Identifier[] = [];
  if (!input || !ts.isIdentifier(input) || !referencesTo(p, input).every((r) => readsOrDestructures(r, "write", writes)) || writes.length !== 1) {
    return [...findings, `${at(p, register)}: registerInitLaunchdService does not read write from its input through one const destructuring`];
  }
  const write = writes[0];
  for (const ref of referencesTo(p, write)) {
    const read = ts.isPropertyAccessExpression(ref.parent) && ref.parent.expression === ref && isRead(ref.parent);
    if (!read && !passedReadOnly(p, ref)) findings.push(`${at(p, ref)}: ${write.text} is used other than as a property read or an argument its callee only reads`);
  }
  const writeCalls = callsTo(p.sf, "writeInitLaunchdPlist");
  if (writeCalls.length === 0) findings.push(`${p.file}: writeInitLaunchdPlist is never called`);
  for (const call of writeCalls) {
    const a = call.arguments[0];
    if (call.arguments.length !== 1 || !a || !ts.isIdentifier(a) || symbolAt(p, a) !== p.checker.getSymbolAtLocation(write)) {
      findings.push(`${at(p, call)}: writeInitLaunchdPlist is called with something other than registerInitLaunchdService's ${write.text}`);
    }
  }
  return findings;
}

/**
 * Findings, each naming a file (and the line when it is anchored to a node),
 * against init's launch sites: in init.ts, rules A-D above, and every accepted
 * spawn call except the one MCP smoke call takes buildInitDirectLaunch's
 * environment (directly or spread into one object with no authentication input
 * added); the launchd HARPER_SET_CONFIG is initHarperSetConfig's string and is
 * used only as registerInitLaunchdService's write.setConfig. In cli.ts,
 * registerInitLaunchdService passes that `write` to writeInitLaunchdPlist and
 * otherwise reads it or passes it to a callee that only reads it, and
 * writeInitLaunchdPlist passes `setConfig` from its options to
 * buildLaunchdPlist and only reads its options.
 * writeInitLaunchdPlist writes buildLaunchdPlist's result unchanged to
 * `plistPath`. buildInitDirectLaunch, initHarperSetConfig, buildInitDirectConfig,
 * buildInitDirectEnv, buildInitLaunchdConfig and buildInitLaunchdEnvironment are
 * declared only by their import from init-launch-auth, and buildLaunchdPlist
 * only by its declaration in cli.ts.
 * The direct launch is built by one buildInitDirectLaunch call whose argument
 * is an object literal with exactly the `config` and `env` members, the
 * `config` member's value a direct, non-optional call to buildInitDirectConfig
 * and the `env` member's value a direct, non-optional call to buildInitDirectEnv;
 * initHarperSetConfig is called exactly once with a direct, non-optional call to
 * buildInitLaunchdConfig as its single argument.
 */
export function initLaunchSiteFindings(initSource: string, cliSource: string): string[] {
  const init = parse(INIT_SOURCE, initSource);
  const cli = parse(CLI_SOURCE, cliSource);
  return [
    ...builderBindingFindings(init, "buildInitDirectLaunch", "../lib/init-launch-auth.js"),
    ...builderBindingFindings(init, "initHarperSetConfig", "../lib/init-launch-auth.js"),
    ...builderBindingFindings(init, "buildInitDirectConfig", "../lib/init-launch-auth.js"),
    ...builderBindingFindings(init, "buildInitDirectEnv", "../lib/init-launch-auth.js"),
    ...builderBindingFindings(init, "buildInitLaunchdConfig", "../lib/init-launch-auth.js"),
    ...builderBindingFindings(cli, "buildInitLaunchdEnvironment", "./lib/init-launch-auth.js"),
    ...builderBindingFindings(cli, "buildLaunchdPlist", undefined),
    ...launchFindings(init),
    ...launchdSetConfigFindings(init),
    ...plistWriterFindings(cli),
  ];
}

/** initLaunchSiteFindings for the init.ts and cli.ts under `repoRoot`. */
export function repoLaunchSiteFindings(repoRoot: string = HELPER_REPO): string[] {
  return initLaunchSiteFindings(readFileSync(join(repoRoot, INIT_SOURCE), "utf8"), readFileSync(join(repoRoot, CLI_SOURCE), "utf8"));
}

/**
 * `flair init`'s authentication: its launch sites pass initLaunchSiteFindings
 * and both launches carry the production block. The launches are built with
 * this checkout's builders, so a `repoRoot` that is not this checkout is
 * refused.
 */
export function repoInitAuthentication(repoRoot: string = HELPER_REPO): Authentication {
  if (realpathSync(repoRoot) !== realpathSync(HELPER_REPO)) {
    throw new ProductionAuthError(
      `repoInitAuthentication builds the launches with the builders in ${HELPER_REPO}, so it cannot check ${repoRoot}; use repoLaunchSiteFindings to check another checkout's launch sites`,
    );
  }
  const findings = repoLaunchSiteFindings(repoRoot);
  if (findings.length > 0) throw new ProductionAuthError(findings.join("; "));
  const [first] = assertLaunchAuthentication(initLaunchInputs());
  return first.authentication;
}

/**
 * Every key whose value differs between flair init's block and the compared
 * one, named. With `exact`, a key only the compared block carries also counts.
 */
export function authenticationDiffs(init: Authentication, compared: Record<string, unknown>, label: string, exact: boolean): string[] {
  const keys = new Set([...Object.keys(init), ...(exact ? Object.keys(compared) : [])]);
  const diffs: string[] = [];
  for (const k of [...keys].sort()) {
    const want = Object.prototype.hasOwnProperty.call(init, k) ? JSON.stringify(init[k]) : "(unset)";
    const got = Object.prototype.hasOwnProperty.call(compared, k) ? JSON.stringify(compared[k]) : "(unset)";
    if (want !== got) diffs.push(`authentication.${k}: flair init writes ${want}, ${label} ${got}`);
  }
  return diffs;
}

/** The started instance's own authentication configuration, read through its operations API. */
export async function runningAuthentication(h: Pick<HarperInstance, "opsURL" | "admin">): Promise<Record<string, unknown>> {
  const res = await fetch(h.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Basic ${Buffer.from(`${h.admin.username}:${h.admin.password}`).toString("base64")}` },
    body: JSON.stringify({ operation: "get_configuration" }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (res.status !== 200) throw new ProductionAuthError(`get_configuration answered ${res.status}`);
  let config: any;
  try {
    config = JSON.parse(text);
  } catch {
    throw new ProductionAuthError("get_configuration answered a body that is not JSON");
  }
  if (!config || typeof config.authentication !== "object" || config.authentication === null) {
    throw new ProductionAuthError("get_configuration carries no authentication section");
  }
  return config.authentication as Record<string, unknown>;
}

/** Fails, naming each key, unless the started instance runs flair init's authentication values. */
export async function assertProductionAuth(h: Pick<HarperInstance, "opsURL" | "admin">, repoRoot: string = HELPER_REPO): Promise<void> {
  const init = repoInitAuthentication(repoRoot);
  const diffs = [
    ...authenticationDiffs(init, PRODUCTION_AUTHENTICATION, "the layered block sets", true),
    ...authenticationDiffs(init, await runningAuthentication(h), "the running instance has", false),
  ];
  if (diffs.length > 0) throw new ProductionAuthError(diffs.join("; "));
}
