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
 * initLaunchSiteFindings is an allowlist, not a resolver: in init.ts, every
 * binding from node:child_process (named, renamed, namespace, default or
 * import-equals) and every global `Bun` may be used only as the direct callee
 * of a call with exactly three arguments whose second is an array literal and
 * whose third is an object literal with no top-level spread; every other
 * reference is a finding, whatever form it takes. The one exception is the
 * exact MCP smoke call, whose environment is not buildInitDirectLaunch's.
 * A require(...) call or dynamic import(...) in init.ts is a finding, whatever
 * its argument, and nothing else may use buildInitDirectLaunch's environment.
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

/** The child_process exports that start a process, by the name they are written as. */
const PROCESS_LAUNCH_FUNCTIONS: ReadonlySet<string> = new Set(["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]);

/** A binding that resolves to node:child_process or the global Bun, and how it is declared. */
interface LaunchBinding {
  /** The declaration form, named in a finding. */
  form: string;
  /** The child_process export the binding names, when it names one. */
  launch?: string;
  /** The identifier that declares the binding. */
  decl?: ts.Identifier;
}

/** The launch bindings `p` declares: every child_process import binding and every global `Bun`. */
function launchBindings(p: Parsed, findings: string[]): Map<ts.Symbol, LaunchBinding> {
  const bindings = new Map<ts.Symbol, LaunchBinding>();
  const bind = (name: ts.Identifier, binding: LaunchBinding): void => {
    const symbol = p.checker.getSymbolAtLocation(name);
    if (symbol) bindings.set(symbol, { ...binding, decl: name });
  };
  for (const statement of p.sf.statements) {
    if (ts.isImportDeclaration(statement)) {
      const from = ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : "";
      if (from !== "node:child_process" && from !== "child_process") continue;
      const clause = statement.importClause;
      if (!clause || clause.isTypeOnly) continue;
      if (clause.name) {
        bind(clause.name, { form: "default import" });
        findings.push(`${at(p, clause.name)}: a child_process default import is not a launch function the guard accepts`);
      }
      const named = clause.namedBindings;
      if (named && ts.isNamespaceImport(named)) {
        bind(named.name, { form: "namespace import" });
      } else if (named && ts.isNamedImports(named)) {
        for (const element of named.elements) {
          if (element.isTypeOnly) continue;
          const imported = element.propertyName ? element.propertyName.text : element.name.text;
          bind(element.name, { form: element.propertyName ? "renamed import" : "named import", launch: imported });
        }
      }
    } else if (ts.isImportEqualsDeclaration(statement) && ts.isExternalModuleReference(statement.moduleReference)) {
      const reference = statement.moduleReference.expression;
      const from = reference && ts.isStringLiteral(reference) ? reference.text : "";
      if (from === "node:child_process" || from === "child_process") bind(statement.name, { form: "import-equals" });
    }
  }
  return bindings;
}

/** An accepted use of a launch binding: the binding as the direct callee of a three-argument launch call. */
interface AcceptedLaunch {
  ref: ts.Identifier;
  binding: LaunchBinding;
  call: ts.CallExpression;
}

/**
 * The finding for one reference to a launch binding. The only accepted use
 * pushes it to `accepted` and returns undefined: the binding itself is the
 * direct callee of a call with exactly three arguments whose second is an
 * array literal and whose third is an object literal with no top-level spread.
 */
function launchUseFinding(p: Parsed, ref: ts.Identifier, binding: LaunchBinding, accepted: AcceptedLaunch[]): string | undefined {
  const parent = ref.parent;
  if (ts.isCallExpression(parent) && parent.expression === ref) {
    const count = parent.arguments.length;
    if (count !== 3) return `${at(p, ref)}: a ${binding.form} launch with ${count} arguments, not three`;
    const args = parent.arguments[1];
    const options = parent.arguments[2];
    if (!ts.isArrayLiteralExpression(args)) return `${at(p, ref)}: a ${binding.form} launch whose argument 1 is not an array literal`;
    if (!ts.isObjectLiteralExpression(options)) return `${at(p, ref)}: a ${binding.form} launch whose argument 2 is not an object literal`;
    if (options.properties.some(ts.isSpreadAssignment)) return `${at(p, ref)}: a ${binding.form} launch whose options carry a top-level spread`;
    accepted.push({ ref, binding, call: parent });
    return undefined;
  }
  if (ts.isVariableDeclaration(parent) && parent.initializer === ref) return `${at(p, ref)}: a ${binding.form} bound to a variable alias`;
  if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === ref) {
    const name = ts.isPropertyAccessExpression(parent) ? parent.name.text : undefined;
    return name === "call" || name === "apply"
      ? `${at(p, ref)}: a ${binding.form} invoked through .${name}`
      : `${at(p, ref)}: a ${binding.form} property or element access`;
  }
  let cur: ts.Node = ref;
  while (ts.isParenthesizedExpression(cur.parent) || ts.isAsExpression(cur.parent) || ts.isTypeAssertionExpression(cur.parent) ||
    ts.isNonNullExpression(cur.parent) || ts.isSatisfiesExpression(cur.parent)) cur = cur.parent;
  const outer = cur.parent;
  if ((ts.isPropertyAccessExpression(outer) || ts.isElementAccessExpression(outer)) && outer.expression === cur) {
    return `${at(p, ref)}: a parenthesized or asserted ${binding.form} property or element access`;
  }
  if (ts.isCallExpression(outer)) {
    if (outer.expression === cur) return `${at(p, ref)}: a parenthesized or asserted ${binding.form} callee`;
    if (outer.arguments.includes(cur as ts.Expression)) return `${at(p, ref)}: a ${binding.form} passed as an argument`;
  }
  return `${at(p, ref)}: a ${binding.form} used other than as a direct three-argument launch call`;
}

/** Whether `call` is exactly the MCP smoke launch `spawn("npx", ["-y", mcpServerSpec()], { env: { ...process.env, FLAIR_AGENT_ID: agentId, FLAIR_URL: httpUrl }, stdio: ["pipe", "pipe", "pipe"] })`. The two named env properties may appear in either order. */
function isMcpSmokeCall(call: ts.CallExpression): boolean {
  if (!ts.isIdentifier(call.expression) || call.expression.text !== "spawn") return false;
  if (call.arguments.length !== 3) return false;
  const [command, args, options] = call.arguments;
  if (!ts.isStringLiteral(command) || command.text !== "npx") return false;
  if (!ts.isArrayLiteralExpression(args) || args.elements.length !== 2) return false;
  const [flag, spec] = args.elements;
  if (!ts.isStringLiteral(flag) || flag.text !== "-y") return false;
  if (!ts.isCallExpression(spec) || !ts.isIdentifier(spec.expression) || spec.expression.text !== "mcpServerSpec" || spec.arguments.length !== 0) return false;
  if (!ts.isObjectLiteralExpression(options) || options.properties.length !== 2 || options.properties.some(ts.isSpreadAssignment)) return false;
  const env = memberValue(options, "env");
  const stdio = memberValue(options, "stdio");
  if (!env || !ts.isObjectLiteralExpression(env) || env.properties.length !== 3) return false;
  const spread = env.properties[0];
  if (!ts.isSpreadAssignment(spread) || !ts.isPropertyAccessExpression(spread.expression) || spread.expression.name.text !== "env" ||
    !ts.isIdentifier(spread.expression.expression) || spread.expression.expression.text !== "process") return false;
  const wanted = new Map<string, string>([["FLAIR_AGENT_ID", "agentId"], ["FLAIR_URL", "httpUrl"]]);
  const seen = new Set<string>();
  for (const member of env.properties.slice(1)) {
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

/** init.ts: every `require(...)` call and every dynamic `import(...)`, whatever their argument. */
function requireAndImportFindings(p: Parsed): string[] {
  const findings: string[] = [];
  walk(p.sf, (n) => {
    if (!ts.isCallExpression(n)) return;
    if (n.expression.kind === ts.SyntaxKind.ImportKeyword) {
      findings.push(`${at(p, n)}: a dynamic import in init.ts, whose header requires top-level imports only`);
    } else if (ts.isIdentifier(n.expression) && n.expression.text === "require") {
      findings.push(`${at(p, n)}: a require(...) call in init.ts, whose header requires top-level imports only`);
    }
  });
  return findings;
}

/** Calls to a process-launch name that is not a declared launch binding, e.g. an unimported `spawn(...)`. */
function unresolvedLaunchFindings(p: Parsed, bindings: Map<ts.Symbol, LaunchBinding>): string[] {
  const findings: string[] = [];
  const declared = (id: ts.Identifier): boolean => {
    const symbol = symbolAt(p, id);
    return symbol !== undefined && bindings.has(symbol);
  };
  walk(p.sf, (n) => {
    if (!ts.isCallExpression(n) || !ts.isIdentifier(n.expression)) return;
    const name = n.expression.text;
    if (name === "require" || !PROCESS_LAUNCH_FUNCTIONS.has(name) || declared(n.expression)) return;
    findings.push(`${at(p, n)}: the process launch ${name}(...) is not a declared launch binding`);
  });
  return findings;
}

/** init.ts: every launch binding is used only as the direct callee of a three-argument launch call (the one exact MCP smoke call excepted), and nothing else uses buildInitDirectLaunch's environment. */
function directLaunchFindings(p: Parsed): string[] {
  const findings: string[] = [];
  const bindings = launchBindings(p, findings);
  const uses: { id: ts.Identifier; binding: LaunchBinding }[] = [];
  for (const binding of bindings.values()) {
    if (binding.decl) for (const ref of referencesTo(p, binding.decl)) uses.push({ id: ref, binding });
  }
  walk(p.sf, (n) => {
    if (!ts.isIdentifier(n) || n.text !== "Bun" || symbolAt(p, n) !== undefined) return;
    if (ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) return;
    uses.push({ id: n, binding: { form: "global Bun" } });
  });
  const accepted: AcceptedLaunch[] = [];
  for (const use of uses) {
    const finding = launchUseFinding(p, use.id, use.binding, accepted);
    if (finding) findings.push(finding);
  }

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
  const launch = constBinding(build);
  if (!launch) return [...findings, `${at(p, build)}: buildInitDirectLaunch's result is not bound to a const`];

  const launchSymbol = p.checker.getSymbolAtLocation(launch);
  const isLaunchEnv = (e: ts.Expression): boolean =>
    ts.isPropertyAccessExpression(e) && e.name.text === "env" && ts.isIdentifier(e.expression) && symbolAt(p, e.expression) === launchSymbol;
  /** `{ ...launch.env, NAME: value, ... }` whose other members name no authentication input. */
  const isDerivedEnv = (e: ts.Expression): boolean =>
    ts.isObjectLiteralExpression(e) &&
    e.properties.filter(ts.isSpreadAssignment).length === 1 &&
    e.properties.every((m) =>
      ts.isSpreadAssignment(m)
        ? isLaunchEnv(m.expression)
        : (ts.isPropertyAssignment(m) || ts.isShorthandPropertyAssignment(m)) && nameText(m.name) !== undefined && !isLaunchAuthenticationInput(nameText(m.name)!));
  /** The accepted launch whose third argument's `env` is `value`. */
  const acceptedWithEnv = (value: ts.Node): ts.CallExpression | undefined => {
    for (const { call } of accepted) {
      const options = call.arguments[2];
      if (ts.isObjectLiteralExpression(options) && memberValue(options, "env") === value) return call;
    }
    return undefined;
  };

  // Every use of the launch is "launch.env", given to an accepted launch directly or spread into one object with no authentication input added.
  for (const ref of referencesTo(p, launch)) {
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
        const aliasRefs = referencesTo(p, alias);
        for (const r of aliasRefs) {
          if (!acceptedWithEnv(r)) findings.push(`${at(p, r)}: ${alias.text} is used other than as a spawn environment`);
        }
        if (aliasRefs.length > 0) continue;
      }
    }
    findings.push(`${at(p, access)}: launch.env is used other than as a spawn environment`);
  }

  // Exactly one MCP smoke call exists, and it is the exact call; every other accepted launch takes the direct launch environment.
  const npx = accepted.filter(({ ref, binding, call }) =>
    binding.form === "named import" && binding.launch === "spawn" && ref.text === "spawn" &&
    call.arguments[0] !== undefined && ts.isStringLiteral(call.arguments[0]) && call.arguments[0].text === "npx");
  let exempt: AcceptedLaunch | undefined;
  if (npx.length !== 1) {
    findings.push(`${p.file}: the MCP smoke call (spawn("npx", ...)) occurs ${npx.length} times, not once`);
  } else if (!isMcpSmokeCall(npx[0].call)) {
    findings.push(`${at(p, npx[0].call)}: the MCP smoke call's arguments or environment changed`);
  } else {
    exempt = npx[0];
  }

  for (const info of accepted) {
    if (info === exempt) continue;
    const options = info.call.arguments[2] as ts.ObjectLiteralExpression;
    const env = memberValue(options, "env");
    let ok = env !== undefined && (isLaunchEnv(env) || isDerivedEnv(env));
    if (!ok && env !== undefined && ts.isIdentifier(env)) {
      const decl = symbolAt(p, env)?.valueDeclaration;
      ok = decl !== undefined && ts.isVariableDeclaration(decl) && decl.initializer !== undefined &&
        constBinding(decl.initializer) !== undefined && isDerivedEnv(decl.initializer);
    }
    if (!ok) findings.push(`${at(p, info.call)}: a spawn whose environment is not the direct launch environment`);
  }

  findings.push(...requireAndImportFindings(p));
  findings.push(...unresolvedLaunchFindings(p, bindings));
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
 * against init's launch sites: in init.ts, every node:child_process binding
 * (named, renamed, namespace, default or import-equals) and every global `Bun`
 * is used only as the direct callee of a three-argument call whose second
 * argument is an array literal and whose third is an object literal with no
 * top-level spread, the one exact MCP smoke call is that exact call, every
 * other such call takes buildInitDirectLaunch's environment (directly or
 * spread into one object with no authentication input added), every require
 * or dynamic import is a finding, and nothing else uses that environment; the
 * launchd HARPER_SET_CONFIG is initHarperSetConfig's string and is used only
 * as registerInitLaunchdService's write.setConfig. In cli.ts,
 * registerInitLaunchdService passes that `write` to writeInitLaunchdPlist and
 * otherwise reads it or passes it to a callee that only reads it, and
 * writeInitLaunchdPlist passes `setConfig` from its options to
 * buildLaunchdPlist and only reads its options.
 * writeInitLaunchdPlist writes buildLaunchdPlist's result unchanged to
 * `plistPath`. buildInitDirectLaunch, initHarperSetConfig and
 * buildInitLaunchdEnvironment are declared only by their import from
 * init-launch-auth, and buildLaunchdPlist only by its declaration in cli.ts.
 */
export function initLaunchSiteFindings(initSource: string, cliSource: string): string[] {
  const init = parse(INIT_SOURCE, initSource);
  const cli = parse(CLI_SOURCE, cliSource);
  return [
    ...builderBindingFindings(init, "buildInitDirectLaunch", "../lib/init-launch-auth.js"),
    ...builderBindingFindings(init, "initHarperSetConfig", "../lib/init-launch-auth.js"),
    ...builderBindingFindings(cli, "buildInitLaunchdEnvironment", "./lib/init-launch-auth.js"),
    ...builderBindingFindings(cli, "buildLaunchdPlist", undefined),
    ...directLaunchFindings(init),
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
