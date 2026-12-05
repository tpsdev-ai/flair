/**
 * The authentication configuration `flair init` writes, applied to every
 * Harper the census and current-policy checks start, and the checks that keep
 * the two equal.
 *
 * `flair init` (src/commands/init.ts) starts Harper, and writes the launchd
 * service, with HARPER_SET_CONFIG carrying an `authentication` block. These
 * checks layer the same block on the shared test Harper (startHarper) through
 * its serverEnv, and remove any ambient environment that would override it.
 * initAuthentication() reads every `authentication` entry in init.ts, written
 * out or shorthand, and requires each launch configuration init.ts sets
 * (HARPER_SET_CONFIG, setConfig) to carry one, so a change there that the
 * layered block does not follow fails, naming the key;
 * runningAuthentication() reads the started instance's own configuration, so
 * a layer that did not take effect fails the same way.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type { HarperInstance } from "./harper-lifecycle";

export type AuthValue = string | number | boolean | null;
export type Authentication = Record<string, AuthValue>;

/** The `authentication` block `flair init` writes. */
export const PRODUCTION_AUTHENTICATION: Readonly<Authentication> = Object.freeze({ authorizeLocal: false, enableSessions: true });

/** Where `flair init` writes it, relative to the repository root. */
export const INIT_SOURCE = join("src", "commands", "init.ts");

/** The repository these helpers belong to. */
const HELPER_REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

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

function literal(node: ts.Expression, sf: ts.SourceFile, at: string): AuthValue {
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  throw new ProductionAuthError(`${at}: authentication value is not a literal: ${node.getText(sf)}`);
}

/** The properties that carry a launch configuration in init.ts: the env var, and the launchd writer's input. */
const LAUNCH_CONFIG_KEYS = new Set(["HARPER_SET_CONFIG", "setConfig"]);

function propertyName(n: ts.Node): string | undefined {
  if (!(ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n))) return undefined;
  return ts.isIdentifier(n.name) || ts.isStringLiteral(n.name) ? n.name.text : undefined;
}

/** The identifiers an assignment target writes, including destructuring targets. */
function assignedNames(target: ts.Expression, out: ts.Identifier[]): void {
  if (ts.isIdentifier(target)) out.push(target);
  else if (ts.isParenthesizedExpression(target)) assignedNames(target.expression, out);
  else if (ts.isArrayLiteralExpression(target)) target.elements.forEach((e) => assignedNames(ts.isSpreadElement(e) ? e.expression : e, out));
  else if (ts.isObjectLiteralExpression(target)) {
    for (const p of target.properties) {
      if (ts.isShorthandPropertyAssignment(p)) out.push(p.name);
      else if (ts.isPropertyAssignment(p)) assignedNames(p.initializer, out);
      else if (ts.isSpreadAssignment(p)) assignedNames(p.expression, out);
    }
  }
}

/**
 * The `authentication` block `flair init` writes, read from its source. Every
 * `authentication` entry in the file, written out or shorthand, must be the
 * same literal block, and every launch configuration it sets (a
 * HARPER_SET_CONFIG or setConfig property) must resolve to a
 * `JSON.stringify({ ... })` of an object with an `authentication` entry. A
 * binding the reader resolves through must be a `const` that is never assigned
 * again; any other binding is unresolved and throws.
 */
export function initAuthentication(source: string, file = INIT_SOURCE): Authentication {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const lineOf = (n: ts.Node): string => `${file}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`;
  const declared = new Map<string, ts.VariableDeclaration[]>();
  const assigned = new Map<string, ts.Node[]>();
  const collect = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) declared.set(n.name.text, [...(declared.get(n.name.text) ?? []), n]);
    const targets: ts.Identifier[] = [];
    if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) assignedNames(n.left, targets);
    if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken)) assignedNames(n.operand, targets);
    for (const t of targets) assigned.set(t.text, [...(assigned.get(t.text) ?? []), n]);
    ts.forEachChild(n, collect);
  };
  collect(sf);
  const resolve = (e: ts.Expression, at: string): ts.Expression => {
    if (!ts.isIdentifier(e)) return e;
    const found = declared.get(e.text) ?? [];
    if (found.length !== 1) throw new ProductionAuthError(`${at}: ${e.text} does not resolve to one declaration in ${file}`);
    if (!(ts.getCombinedNodeFlags(found[0]) & ts.NodeFlags.Const)) throw new ProductionAuthError(`${at}: ${e.text} is unresolved: its declaration at ${lineOf(found[0])} is not const`);
    const later = assigned.get(e.text);
    if (later) throw new ProductionAuthError(`${at}: ${e.text} is unresolved: it is assigned again at ${later.map(lineOf).join(", ")}`);
    return found[0].initializer!;
  };
  const blocks: { at: string; value: Authentication }[] = [];
  const visit = (n: ts.Node): void => {
    const name = propertyName(n);
    const at = `${file}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`;
    if (name === "authentication") {
      const init = ts.isPropertyAssignment(n) ? n.initializer : resolve((n as ts.ShorthandPropertyAssignment).name, at);
      if (!ts.isObjectLiteralExpression(init)) throw new ProductionAuthError(`${at}: authentication is not an object literal`);
      const value: Authentication = {};
      for (const p of init.properties) {
        if (!ts.isPropertyAssignment(p) || !(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) {
          throw new ProductionAuthError(`${at}: authentication entry is not a literal property: ${p.getText(sf)}`);
        }
        value[p.name.text] = literal(p.initializer, sf, at);
      }
      blocks.push({ at, value });
    } else if (name !== undefined && LAUNCH_CONFIG_KEYS.has(name)) {
      const value = resolve(ts.isPropertyAssignment(n) ? n.initializer : (n as ts.ShorthandPropertyAssignment).name, at);
      const arg = ts.isCallExpression(value) && value.expression.getText(sf) === "JSON.stringify" && value.arguments[0] ? resolve(value.arguments[0], at) : undefined;
      if (!arg || !ts.isObjectLiteralExpression(arg)) throw new ProductionAuthError(`${at}: ${name} is not resolved to JSON.stringify of an object literal`);
      if (!arg.properties.some((p) => propertyName(p) === "authentication")) throw new ProductionAuthError(`${at}: ${name} carries no authentication entry`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  if (blocks.length === 0) throw new ProductionAuthError(`${file}: no authentication block found`);
  const first = JSON.stringify(sortKeys(blocks[0].value));
  for (const b of blocks.slice(1)) {
    if (JSON.stringify(sortKeys(b.value)) !== first) {
      throw new ProductionAuthError(`${file}: authentication blocks differ: ${blocks[0].at} ${first} and ${b.at} ${JSON.stringify(sortKeys(b.value))}`);
    }
  }
  return blocks[0].value;
}

function sortKeys(a: Authentication): Authentication {
  return Object.fromEntries(Object.keys(a).sort().map((k) => [k, a[k]]));
}

/** `flair init`'s authentication block, read from this repository's source. */
export function repoInitAuthentication(repoRoot: string = HELPER_REPO): Authentication {
  return initAuthentication(readFileSync(join(repoRoot, INIT_SOURCE), "utf8"));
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
