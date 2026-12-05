#!/usr/bin/env node
// check-credentialed-sends.mjs — flair#3232's one-seam gate for the CLI.
//
// WHAT IT ENFORCES. In the CLI source (src/**), a request whose headers carry
// an Authorization value is sent only by src/lib/auth-resolve.ts (authedRequest
// and its senders) or by src/lib/instance-credential-send.ts (the helper a
// direct send uses). Every other such send is a SITE, and each site must have a
// row in scripts/ci/credentialed-sends.allowlist.json naming its class and the
// reason it is not sent through the helper. The allowlist shrinks by deletion:
// a row whose site is gone fails the gate too, so it is removed with the site.
//
// WHAT COUNTS AS A SITE. Found with TypeScript's parser (the lockfile's
// `typescript`, so the CI job installs dependencies first):
//
//   1. A call to `fetch`, to any callee whose name contains "fetch" (fetchImpl,
//      deps.fetch, globalThis.fetch), or to `sendJsonRequest`, when its request
//      headers carry an Authorization value. For a fetch-like call that is its
//      second argument's `headers`; for sendJsonRequest it is a fourth argument
//      other than `undefined`. Headers are followed through object literals,
//      spreads, conditionals, `new Headers(...)`, and identifiers and functions
//      declared in the same file, including a later `x.Authorization = ...`,
//      `x["authorization"] = ...` or `x.set("authorization", ...)` on that
//      identifier.
//   2. Any other place that builds an Authorization header (an object property
//      named Authorization in any letter case, or one of those assignments)
//      that no site of kind 1 in the same file uses. A header built in one place
//      and sent by a wrapper elsewhere is still a site.
//
// A site's key is its file, its enclosing functions, the call (or the
// property's object) normalized, and an ordinal among identical keys: never a
// line number, so unrelated edits do not move it.
//
// USAGE
//   node scripts/ci/check-credentialed-sends.mjs [--root <dir>] [--allowlist <file>] [--list]
// `--root` scans another tree's src/ (a test fixture, an older checkout).
// `--list` prints every site found, with its line, and exits 0.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const HERE = dirname(fileURLToPath(import.meta.url));

/** The two files allowed to send a request with an Authorization header. */
export const EXEMPT_FILES = ["src/lib/auth-resolve.ts", "src/lib/instance-credential-send.ts"];

/** The classes an allowlist row may name (the ruling on flair#3238 round 2, R3 + R5). */
export const CLASSES = [
  "fixed loopback",
  "explicit only",
  "cluster credential (1c)",
  "deferred (1c)",
  "pending round 3",
  "not a Flair credential",
  // An Ed25519 agent signature (TPS-Ed25519): no admin credential is attached.
  "agent signature",
  // A header written into a client configuration this command prints or saves; no request is sent.
  "not a send",
];

function parseArgs(argv) {
  const out = { root: resolve(HERE, "..", ".."), allowlist: null, list: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root") out.root = resolve(argv[++i]);
    else if (a === "--allowlist") out.allowlist = resolve(argv[++i]);
    else if (a === "--list") out.list = true;
    else {
      process.stderr.write(`check-credentialed-sends: unknown argument ${a}\n`);
      process.exit(2);
    }
  }
  out.allowlist ??= join(out.root, "scripts", "ci", "credentialed-sends.allowlist.json");
  return out;
}

function sourceFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) files.push(...sourceFiles(path));
    else if (/\.(c|m)?ts$/.test(entry) && !entry.endsWith(".d.ts")) files.push(path);
  }
  return files.sort();
}

const isAuthorizationName = (text) => text.toLowerCase() === "authorization";

function propertyNameText(name) {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  return null;
}

function unwrap(node) {
  let n = node;
  while (n && (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isTypeAssertionExpression(n) || ts.isSatisfiesExpression?.(n))) {
    n = n.expression;
  }
  return n;
}

const collapse = (text) => text.replace(/\s+/g, " ").trim();

/** One scanned file: its declarations by name, and its Authorization-building nodes. */
class FileScan {
  constructor(path, rel) {
    this.rel = rel;
    const text = readFileSync(path, "utf-8");
    this.sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    this.decls = new Map(); // name -> initializer expressions / function bodies
    this.headerBuilders = []; // nodes that build an Authorization header
    this.mutations = new Map(); // identifier name -> Authorization-building assignment nodes
    this.collect(this.sf);
  }

  addDecl(name, node) {
    if (!this.decls.has(name)) this.decls.set(name, []);
    this.decls.get(name).push(node);
  }

  collect(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) this.addDecl(node.name.text, node.initializer);
    if (ts.isFunctionDeclaration(node) && node.name) this.addDecl(node.name.text, node);
    if ((ts.isPropertyAssignment(node) || ts.isPropertySignature?.(node)) && node.name && isAuthorizationName(propertyNameText(node.name) ?? "")) {
      if (ts.isPropertyAssignment(node)) this.headerBuilders.push(node);
    }
    if (ts.isShorthandPropertyAssignment(node) && isAuthorizationName(node.name.text)) this.headerBuilders.push(node);
    // x.Authorization = ..., x["authorization"] = ...
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const left = unwrap(node.left);
      let target = null;
      if (ts.isPropertyAccessExpression(left) && isAuthorizationName(left.name.text)) target = left.expression;
      if (ts.isElementAccessExpression(left) && ts.isStringLiteralLike(left.argumentExpression) && isAuthorizationName(left.argumentExpression.text)) target = left.expression;
      if (target) this.addMutation(target, node);
    }
    // x.set("authorization", ...) / x.append("authorization", ...)
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ["set", "append"].includes(node.expression.name.text)) {
      const first = node.arguments[0];
      if (first && ts.isStringLiteralLike(first) && isAuthorizationName(first.text)) this.addMutation(node.expression.expression, node);
    }
    ts.forEachChild(node, (child) => this.collect(child));
  }

  addMutation(target, node) {
    this.headerBuilders.push(node);
    const t = unwrap(target);
    if (ts.isIdentifier(t)) {
      if (!this.mutations.has(t.text)) this.mutations.set(t.text, []);
      this.mutations.get(t.text).push(node);
    }
  }

  line(node) {
    return this.sf.getLineAndCharacterOfPosition(node.getStart(this.sf)).line + 1;
  }
}

/**
 * The Authorization-building nodes `expr` (a headers value) reaches, or an
 * empty list when it carries none. `seen` stops cycles through declarations.
 */
function authorizationIn(scan, expr, seen = new Set(), depth = 0) {
  const e = unwrap(expr);
  if (!e || depth > 12) return [];
  if (ts.isObjectLiteralExpression(e)) {
    const found = [];
    for (const p of e.properties) {
      if ((ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && isAuthorizationName(propertyNameText(p.name) ?? "")) found.push(p);
      else if (ts.isSpreadAssignment(p)) found.push(...authorizationIn(scan, p.expression, seen, depth + 1));
    }
    return found;
  }
  if (ts.isConditionalExpression(e)) return [...authorizationIn(scan, e.whenTrue, seen, depth + 1), ...authorizationIn(scan, e.whenFalse, seen, depth + 1)];
  if (ts.isBinaryExpression(e) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(e.operatorToken.kind)) {
    return [...authorizationIn(scan, e.left, seen, depth + 1), ...authorizationIn(scan, e.right, seen, depth + 1)];
  }
  if (ts.isNewExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === "Headers" && e.arguments?.[0]) {
    return authorizationIn(scan, e.arguments[0], seen, depth + 1);
  }
  if (ts.isIdentifier(e)) return identifierAuthorization(scan, e.text, seen, depth);
  if (ts.isCallExpression(e) && ts.isIdentifier(e.expression)) {
    // A same-file function that returns the headers.
    const name = e.expression.text;
    if (seen.has(`fn:${name}`)) return [];
    seen.add(`fn:${name}`);
    const found = [];
    for (const d of scan.decls.get(name) ?? []) {
      const fn = ts.isFunctionDeclaration(d) || ts.isArrowFunction(d) || ts.isFunctionExpression(d) ? d : null;
      if (!fn || !fn.body) continue;
      if (!ts.isBlock(fn.body)) found.push(...authorizationIn(scan, fn.body, seen, depth + 1));
      else {
        const visit = (n) => {
          if (ts.isReturnStatement(n) && n.expression) found.push(...authorizationIn(scan, n.expression, seen, depth + 1));
          if (!ts.isFunctionLike(n)) ts.forEachChild(n, visit);
        };
        ts.forEachChild(fn.body, visit);
      }
    }
    return found;
  }
  return [];
}

function identifierAuthorization(scan, name, seen, depth) {
  if (seen.has(`id:${name}`)) return [];
  seen.add(`id:${name}`);
  const found = [...(scan.mutations.get(name) ?? [])];
  for (const d of scan.decls.get(name) ?? []) {
    if (!ts.isFunctionDeclaration(d)) found.push(...authorizationIn(scan, d, seen, depth + 1));
  }
  return found;
}

/** The request headers of a fetch-like call's init argument. */
function initHeaders(scan, init, seen = new Set(), depth = 0) {
  const e = unwrap(init);
  if (!e || depth > 8) return [];
  if (ts.isObjectLiteralExpression(e)) {
    const found = [];
    for (const p of e.properties) {
      if (ts.isPropertyAssignment(p) && propertyNameText(p.name) === "headers") found.push(...authorizationIn(scan, p.initializer));
      else if (ts.isShorthandPropertyAssignment(p) && p.name.text === "headers") found.push(...identifierAuthorization(scan, "headers", new Set(), 0));
      else if (ts.isSpreadAssignment(p)) found.push(...initHeaders(scan, p.expression, seen, depth + 1));
    }
    return found;
  }
  if (ts.isConditionalExpression(e)) return [...initHeaders(scan, e.whenTrue, seen, depth + 1), ...initHeaders(scan, e.whenFalse, seen, depth + 1)];
  if (ts.isIdentifier(e)) {
    if (seen.has(e.text)) return [];
    seen.add(e.text);
    const found = [];
    for (const d of scan.decls.get(e.text) ?? []) if (!ts.isFunctionDeclaration(d)) found.push(...initHeaders(scan, d, seen, depth + 1));
    return found;
  }
  return [];
}

function calleeName(call) {
  const c = unwrap(call.expression);
  if (ts.isIdentifier(c)) return c.text;
  if (ts.isPropertyAccessExpression(c)) return c.name.text;
  return null;
}

/** The enclosing functions of `node`, outermost first. */
function scopeOf(node) {
  const names = [];
  for (let n = node.parent; n; n = n.parent) {
    let name = null;
    if (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) name = n.name ? n.name.getText() : "<function>";
    else if (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) {
      const p = n.parent;
      if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) name = p.name.text;
      else if (ts.isPropertyAssignment(p)) name = propertyNameText(p.name) ?? "<function>";
      else if (ts.isCallExpression(p)) name = `${calleeName(p) ?? "<call>"}(…)`;
      else name = "<function>";
    } else if (ts.isClassDeclaration(n) && n.name) name = n.name.text;
    if (name) names.unshift(name);
  }
  return names.length > 0 ? names.join(" > ") : "<module>";
}

/** Every site in one file, in source order: { key base, line, kind }. */
function scanFile(scan) {
  const sites = [];
  const used = new Set();
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node);
      let builders = null;
      if (name === "sendJsonRequest") {
        const auth = node.arguments[3];
        const a = unwrap(auth);
        if (a && !(ts.isIdentifier(a) && a.text === "undefined")) builders = [a];
      } else if (name && /fetch/i.test(name) && node.arguments[1]) {
        const found = initHeaders(scan, node.arguments[1]);
        if (found.length > 0) builders = found;
      }
      if (builders) {
        for (const b of builders) used.add(b);
        const first = node.arguments[0] ? collapse(node.arguments[0].getText(scan.sf)).slice(0, 100) : "";
        sites.push({ base: `${scan.rel} | ${scopeOf(node)} | ${name}(${first})`, line: scan.line(node) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(scan.sf);
  for (const b of scan.headerBuilders) {
    if (used.has(b)) continue;
    // A builder reached only through another builder (x.set on a used x) counts as used.
    const owner = ts.isPropertyAssignment(b) || ts.isShorthandPropertyAssignment(b) ? b.parent : b;
    sites.push({ base: `${scan.rel} | ${scopeOf(b)} | builds ${collapse(owner.getText(scan.sf)).slice(0, 100)}`, line: scan.line(b) });
  }
  sites.sort((x, y) => x.line - y.line);
  return sites;
}

export function findSites(root) {
  const srcDir = join(root, "src");
  const sites = [];
  for (const path of sourceFiles(srcDir)) {
    const rel = relative(root, path).split(sep).join("/");
    if (EXEMPT_FILES.includes(rel)) continue;
    const found = scanFile(new FileScan(path, rel));
    const counts = new Map();
    for (const s of found) {
      const n = (counts.get(s.base) ?? 0) + 1;
      counts.set(s.base, n);
      sites.push({ key: `${s.base} #${n}`, file: rel, line: s.line });
    }
  }
  return sites;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const sites = findSites(args.root);
  if (args.list) {
    for (const s of sites) process.stdout.write(`${s.file}:${s.line}\t${s.key}\n`);
    process.stdout.write(`${sites.length} site(s)\n`);
    return 0;
  }
  let allowlist;
  try {
    allowlist = JSON.parse(readFileSync(args.allowlist, "utf-8"));
  } catch (err) {
    process.stderr.write(`check-credentialed-sends: cannot read the allowlist ${args.allowlist}: ${err.message}\n`);
    return 1;
  }
  const problems = [];
  const rows = new Map();
  for (const row of allowlist.sites ?? []) {
    if (typeof row?.site !== "string" || typeof row?.class !== "string" || typeof row?.reason !== "string" || row.reason.trim() === "") {
      problems.push(`an allowlist row is missing its site, class or reason: ${JSON.stringify(row)}`);
      continue;
    }
    if (!CLASSES.includes(row.class)) problems.push(`allowlist row "${row.site}" names class "${row.class}", which is not one of: ${CLASSES.join(", ")}`);
    if (rows.has(row.site)) problems.push(`allowlist row "${row.site}" appears twice`);
    rows.set(row.site, row);
  }
  const found = new Set();
  for (const s of sites) {
    found.add(s.key);
    if (!rows.has(s.key)) {
      problems.push(
        `${s.file}:${s.line} sends a request with an Authorization header outside src/lib/auth-resolve.ts and src/lib/instance-credential-send.ts.\n` +
        `    site: ${s.key}\n` +
        "    Send it through src/lib/instance-credential-send.ts, or add a reviewed row for this site to scripts/ci/credentialed-sends.allowlist.json.",
      );
    }
  }
  for (const key of rows.keys()) {
    if (!found.has(key)) problems.push(`allowlist row "${key}" matches no site in src/: delete the row.`);
  }
  if (problems.length > 0) {
    process.stderr.write(`check-credentialed-sends: ${problems.length} problem(s)\n\n${problems.join("\n\n")}\n`);
    return 1;
  }
  process.stdout.write(`check-credentialed-sends: ${sites.length} allowlisted site(s); every other Authorization-carrying send in src/ goes through auth-resolve or the helper.\n`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
