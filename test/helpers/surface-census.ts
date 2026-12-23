/**
 * Protocol surface census: the MCP tools (native and stdio), the native MCP
 * JSON-RPC methods, the A2A methods and the OAuth dependency's MCP actions,
 * compared with a committed manifest (test/fixtures/surface-census-manifest.json).
 *
 * For each identity the census keeps three facts apart:
 *   - registered: present in the running registry (the native tool table read
 *     by the registry observer, the stdio server's tools/list, a dispatch
 *     branch read from the built source);
 *   - advertised: listed to a stated caller (native tools/list per caller);
 *   - dispatchable or exercised: a request reached the identity, by a named
 *     answer this test observed.
 *
 * The manifest is also the coverage contract: every entry carries a
 * disposition per coverage form (exercised, refusal-only, deferred with a
 * reason, or unwitnessed with a reason and look-alike entry), and
 * coverageContractDiffs() names any form without one.
 */
import { generateKeyPairSync } from "node:crypto";
import { readFileSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";
import ts from "typescript";
import { SignJWT, importPKCS8 } from "jose";
import { startHarper, stopHarper, type HarperInstance } from "./harper-lifecycle";
import { assertProductionAuth, withProductionAuth } from "./production-auth";
import { assertOwnInstance, basicAuthOf } from "./own-harper-instance";
import { observeCensus } from "./registration-census";
import { REQUIRED_REFUSALS, type RequiredRefusal } from "./required-refusals";

// ─── Errors ──────────────────────────────────────────────────────────────────

export type SurfaceCensusCode =
  | "native-dispatch-unreadable"
  | "unrecognized-dispatch-shape"
  | "duplicate-dispatch-branch"
  | "a2a-dispatch-unreadable"
  | "oauth-dispatch-unreadable"
  | "native-tools-unavailable"
  | "stdio-unavailable"
  | "witness-unavailable";

/** A census input could not be read in the shape the census understands; never an empty success. */
export class SurfaceCensusError extends Error {
  readonly code: SurfaceCensusCode;
  constructor(code: SurfaceCensusCode, detail: string) {
    super(`surface census unavailable (${code}): ${detail}`);
    this.name = "SurfaceCensusError";
    this.code = code;
  }
}

/** The most tools/list pages the stdio census reads. */
export const STDIO_LIST_PAGES = 50;

/** The default budget for one stdio JSON-RPC request, in ms. */
export const STDIO_REQUEST_TIMEOUT_MS = 30_000;

/** How long a stdio server gets to exit after SIGTERM before SIGKILL, in ms. */
export const STDIO_EXIT_TIMEOUT_MS = 5_000;

/** The default deadline for reading one HTTP answer body, in ms. */
export const ANSWER_READ_DEADLINE_MS = 10_000;

/**
 * Every tool name the stdio server lists, following nextCursor. A page whose
 * `tools` is not an array, whose tool lacks a non-empty string name, or whose
 * nextCursor is neither absent nor a non-empty string, or a nextCursor still
 * present after STDIO_LIST_PAGES pages, throws stdio-unavailable rather than
 * returning a partial list.
 */
export async function listStdioTools(list: (params: { cursor?: string }) => Promise<any>): Promise<string[]> {
  const listed: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < STDIO_LIST_PAGES; page++) {
    const reply = await list(cursor ? { cursor } : {});
    const at = `tools/list page ${page + 1}`;
    if (!Array.isArray(reply?.result?.tools)) throw new SurfaceCensusError("stdio-unavailable", `${at}: tools is not an array: ${JSON.stringify(reply).slice(0, 300)}`);
    reply.result.tools.forEach((t: any, i: number) => {
      if (typeof t?.name !== "string" || t.name === "") throw new SurfaceCensusError("stdio-unavailable", `${at}: tools[${i}].name is ${JSON.stringify(t?.name) ?? "absent"}, not a non-empty string`);
    });
    const next = reply.result.nextCursor;
    if (next !== undefined && (typeof next !== "string" || next === "")) throw new SurfaceCensusError("stdio-unavailable", `${at}: nextCursor is ${JSON.stringify(next)}, not absent or a non-empty string`);
    listed.push(...reply.result.tools.map((t: { name: string }) => t.name));
    if (next === undefined) return listed;
    cursor = next;
  }
  throw new SurfaceCensusError("stdio-unavailable", `tools/list still had a nextCursor after ${STDIO_LIST_PAGES} pages`);
}

// ─── Manifest and coverage contract ──────────────────────────────────────────

export type Surface = "native-tool" | "stdio-tool" | "native-method" | "a2a-method" | "oauth-action";

/** The coverage forms each surface's entries carry, one disposition per form. */
export const SURFACE_FORMS: Readonly<Record<Surface, readonly string[]>> = {
  "native-tool": ["native-text", "native-structured"],
  "stdio-tool": ["stdio-text"],
  "native-method": ["rpc"],
  "a2a-method": ["rpc"],
  /**
   * enabled-state: a provider configured and MCP OAuth on; flag-off-state:
   * the same provider configuration with MCP OAuth off; no-provider-state: no
   * provider configured and MCP OAuth off (the component's no-provider answer).
   */
  "oauth-action": ["enabled-state", "flag-off-state", "no-provider-state"],
};

export type Disposition =
  /**
   * `cases`: the current-policy cases that run this form
   * (test/helpers/current-policy-cases.ts, each marking the form in its
   * `surface`), with `deferred` saying what they leave to the output-form
   * coverage checks.
   */
  | { disposition: "exercised"; witness: string; cases?: string[]; deferred?: string }
  | { disposition: "refusal-only"; credentials: string[]; answer: string; stored: "unchanged" }
  | { disposition: "deferred"; reason: string; witness?: string }
  /** Declared in the dispatcher source, but its answer equals another entry's, so the census cannot show it was reached. */
  | { disposition: "unwitnessed"; reason: string; sameAs: string };

export interface SurfaceEntry {
  surface: Surface;
  /** Where the identity is registered. */
  registration: string;
  /** How a request selects it. */
  selector: string;
  /** Native tools: the callers whose tools/list includes it. */
  advertisedTo?: string[];
  /** Native tools: the listing rule, when it depends on the caller. */
  advertisedNote?: string;
  /** Native tools: the token scope a tools/call needs. */
  requiredScope?: string;
  /** The answer that shows a request selects this identity without running it (tools), or reaches it by another route (A2A). */
  selected?: string;
  /**
   * OAuth actions: the dispatcher's source returns before the action branch
   * unless the MCP OAuth configuration is enabled, and with the same provider
   * configuration and MCP OAuth off (flag-off-state) the action answers as the
   * unlisted action of its verb does.
   */
  requiresMcpOauth?: boolean;
  forms: Record<string, Disposition>;
}

export interface SurfaceManifest {
  schema: 1;
  /** Caller contexts named by advertisedTo and refusal credentials, by transport. */
  callers: Record<string, { transport: "native" | "stdio"; description: string }>;
  /** Pinned dependency versions whose dispatch the census reads. */
  dependencies: Record<string, string>;
  /** Keyed "<surface>:<identity>". */
  entries: Record<string, SurfaceEntry>;
}

/** The pinned refusal-only identities this manifest must carry as witnessed. */
export function surfaceWitnessedRefusals(list: readonly RequiredRefusal[] = REQUIRED_REFUSALS): RequiredRefusal[] {
  return list.filter((r) => r.witnessed?.manifest === "surface");
}

export interface CoverageCase {
  id: string;
  surface: Surface;
  form: string;
  disposition: Disposition;
}

/** Every (entry, form) with its disposition, in key order: the set a coverage harness consumes. */
export function coverageCases(manifest: SurfaceManifest): CoverageCase[] {
  const out: CoverageCase[] = [];
  for (const id of Object.keys(manifest.entries).sort()) {
    const e = manifest.entries[id];
    for (const form of Object.keys(e.forms ?? {}).sort()) out.push({ id, surface: e.surface, form, disposition: e.forms[form] });
  }
  return out;
}

/** Every refusal-only (entry, form, credential), one per credential kind the form names. */
export function refusalCases(manifest: SurfaceManifest): Array<{ id: string; form: string; credential: string; answer: string }> {
  const out: Array<{ id: string; form: string; credential: string; answer: string }> = [];
  for (const c of coverageCases(manifest)) {
    if (c.disposition.disposition !== "refusal-only") continue;
    for (const credential of c.disposition.credentials) out.push({ id: c.id, form: c.form, credential, answer: c.disposition.answer });
  }
  return out;
}

function dispositionProblem(d: unknown, callers: SurfaceManifest["callers"]): string | null {
  if (!d || typeof d !== "object") return "has no disposition";
  const x = d as Record<string, unknown>;
  if (x.disposition === "exercised") return typeof x.witness === "string" && x.witness ? null : "is exercised without a witness";
  if (x.disposition === "deferred") return typeof x.reason === "string" && x.reason ? null : "is deferred without a reason";
  if (x.disposition === "unwitnessed") {
    return typeof x.reason === "string" && x.reason && typeof x.sameAs === "string" && x.sameAs ? null : "is unwitnessed without a reason and the entry it answers like";
  }
  if (x.disposition === "refusal-only") {
    if (!Array.isArray(x.credentials) || x.credentials.length === 0) return "is refusal-only without a credential kind";
    const unknown = (x.credentials as unknown[]).filter((c) => typeof c !== "string" || !Object.prototype.hasOwnProperty.call(callers, c));
    if (unknown.length > 0) return `is refusal-only for an unnamed credential kind ${JSON.stringify(unknown)}`;
    if (typeof x.answer !== "string" || !x.answer) return "is refusal-only without its named answer";
    if (x.stored !== "unchanged") return "is refusal-only without the unchanged-storage check";
    return null;
  }
  return `has an unknown disposition ${JSON.stringify(x.disposition)}`;
}

/** Every coverage-contract problem in the manifest, by entry and form. */
export function coverageContractDiffs(manifest: SurfaceManifest, required: readonly RequiredRefusal[] = REQUIRED_REFUSALS): string[] {
  const diffs: string[] = [];
  for (const id of Object.keys(manifest.entries).sort()) {
    const e = manifest.entries[id];
    const forms = SURFACE_FORMS[e.surface];
    if (!forms) {
      diffs.push(`coverage entry ${id} has an unknown surface ${JSON.stringify(e.surface)}`);
      continue;
    }
    if (!id.startsWith(`${e.surface}:`)) diffs.push(`coverage entry ${id} is not keyed by its surface ${e.surface}`);
    for (const form of forms) {
      const problem = dispositionProblem(e.forms?.[form], manifest.callers);
      if (problem) diffs.push(`coverage entry ${id} form ${form} ${problem}`);
    }
    for (const form of Object.keys(e.forms ?? {})) if (!forms.includes(form)) diffs.push(`coverage entry ${id} has an unknown form ${form}`);
    for (const form of forms) {
      const d = e.forms?.[form];
      if (d?.disposition !== "unwitnessed") continue;
      if (d.sameAs === id) diffs.push(`coverage entry ${id} form ${form} answers like itself`);
      else if (!manifest.entries[d.sameAs]) diffs.push(`coverage entry ${id} form ${form} answers like ${d.sameAs}, which is not an entry`);
    }
    if (e.requiresMcpOauth) {
      const off = e.forms?.["flag-off-state"];
      const unlisted = `oauth-action:${id.split(":")[1]?.split(" ")[0]} (unlisted)`;
      if (off?.disposition !== "unwitnessed" || off.sameAs !== unlisted) diffs.push(`coverage entry ${id} requires MCP OAuth, but its flag-off-state does not answer like ${unlisted}`);
    }
  }
  for (const r of surfaceWitnessedRefusals(required)) {
    const w = r.witnessed!;
    const d = manifest.entries[w.entry]?.forms?.[w.form];
    if (r.kind === "tool-form") {
      if (!d || d.disposition !== "refusal-only") {
        diffs.push(`required refusal ${r.id} is missing as refusal-only ${w.entry} ${w.form} (found ${d ? d.disposition : "no entry"})`);
        continue;
      }
      for (const c of r.credentials) {
        if (!d.credentials.includes(c)) diffs.push(`required refusal ${r.id} does not name credential ${c}`);
      }
      if (d.answer !== r.refusal) diffs.push(`required refusal ${r.id}: the manifest answer "${d.answer}" is not the pinned refusal "${r.refusal}"`);
    } else if (!d || d.disposition !== "exercised" || d.witness !== r.refusal) {
      diffs.push(`required refusal ${r.id} is not witnessed as "${r.refusal}" by ${w.entry} ${w.form} (found ${d ? JSON.stringify(d) : "no entry"})`);
    }
  }
  return diffs;
}

// ─── Dispatch readers (built source, parsed; nothing is loaded) ──────────────

function parse(source: string, file: string): ts.SourceFile {
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
}

function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (c) => walk(c, visit));
}

function isStringLiteral(n: ts.Node): n is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral {
  return ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n);
}

/**
 * An accepted read of a JSON-RPC method in a dispatcher: the statement or
 * expression the read sits in (whitespace collapsed), and how many distinct
 * places in the file have it. A method branch counts once per method.
 */
export interface DispatchShape {
  id: string;
  context: string | RegExp;
  count: number | "per-method";
}

/**
 * Every place resources/mcp-handler.ts (built) may read a `method`: the HTTP
 * verb guard, the JSON-RPC request check, the one selector binding and the one
 * switch over it. Any other read of a `method` property, of the request message
 * or of the selector is an unrecognized dispatch shape and fails the census.
 */
export const NATIVE_DISPATCH_SHAPES: readonly DispatchShape[] = [
  { id: "http-verb", context: 'method = String(request?.method ?? "POST").toUpperCase()', count: 1 },
  { id: "http-verb-guard", context: 'if (method !== "POST")', count: 1 },
  { id: "message-parse", context: 'msg = typeof text === "string" ? JSON.parse(text) : text', count: 1 },
  { id: "request-check", context: 'if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string")', count: 1 },
  { id: "invalid-request-answer", context: 'return rpcError(msg?.id ?? null, -32600, "invalid request: expected JSON-RPC 2.0")', count: 1 },
  { id: "method-selector", context: "{ id, method: rpcMethod, params } = msg", count: 1 },
  // The principal policy before dispatch (flair#2084); tools/call takes it
  // after its scope check. A guard, not a dispatch.
  { id: "policy-pre-dispatch-guard", context: 'if (rpcMethod !== "tools/call" && (id !== undefined || rpcMethod === "initialize" || rpcMethod === "ping"))', count: 1 },
  { id: "method-switch", context: "switch (rpcMethod)", count: 1 },
  { id: "unlisted-method-answer", context: "return rpcError(id, -32601, `method not found: ${rpcMethod}`)", count: 1 },
];

/**
 * Every place resources/A2AAdapter.ts (built) may read a `method`: in
 * A2AAdapter.post, the request checks and one literal branch per method; in
 * the assigned static connect, the forwarding check and the forward to post.
 */
export const A2A_DISPATCH_SHAPES: readonly DispatchShape[] = [
  { id: "post-message", context: "body = content", count: 1 },
  { id: "post-object-check", context: 'if (!body || typeof body !== "object")', count: 1 },
  { id: "post-request-check", context: 'if (body.jsonrpc !== "2.0" || typeof body.method !== "string")', count: 1 },
  { id: "post-invalid-request-answer", context: 'return rpcError(body.id, -32600, "Invalid Request")', count: 1 },
  { id: "post-id", context: "id = body.id ?? null", count: 1 },
  { id: "post-params", context: "params = body.params ?? {}", count: 1 },
  { id: "post-method-branch", context: /^if \(body\.method === "[^"\\]+"\)$/, count: "per-method" },
  { id: "connect-read", context: "body = await request?.data", count: 1 },
  { id: "connect-unreadable", context: "body = undefined", count: 1 },
  { id: "connect-forward-check", context: 'if (request?.method === "POST" && body && typeof body === "object" && !Array.isArray(body) && typeof body.jsonrpc === "string" && typeof body.method === "string")', count: 1 },
  { id: "connect-forward", context: "return this.post(target, body, request)", count: 1 },
];

interface MethodRead {
  line: number;
  context: string;
  /** The node the context was taken from; distinct places are distinct nodes. */
  at: ts.Node;
}

function isDeclarationName(n: ts.Identifier): boolean {
  const p = n.parent;
  return (
    ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p) || ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p)) && p.name === n) ||
    (ts.isPropertyAccessExpression(p) && p.name === n) ||
    (ts.isBindingElement(p) && p.propertyName === n) ||
    (ts.isPropertyAssignment(p) && p.name === n)
  );
}

/** The statement head or expression a read sits in, whitespace collapsed. */
function contextOf(node: ts.Node, sf: ts.SourceFile): { text: string; at: ts.Node } {
  let n = node;
  while (n.parent && (ts.isBindingElement(n.parent) || ts.isObjectBindingPattern(n.parent) || ts.isArrayBindingPattern(n.parent))) n = n.parent;
  while (
    n.parent &&
    (ts.isExpression(n.parent) || ts.isTemplateSpan(n.parent) || ts.isSpreadAssignment(n.parent) || ts.isPropertyAssignment(n.parent) ||
      ts.isShorthandPropertyAssignment(n.parent) || ts.isComputedPropertyName(n.parent)) &&
    !ts.isFunctionLike(n.parent)
  ) {
    n = n.parent;
  }
  const p = n.parent;
  let text: string;
  let at: ts.Node = n;
  if (p && ts.isVariableDeclaration(p)) {
    text = p.getText(sf);
    at = p;
  } else if (p && ts.isIfStatement(p) && p.expression === n) text = `if (${n.getText(sf)})`;
  else if (p && ts.isSwitchStatement(p) && p.expression === n) text = `switch (${n.getText(sf)})`;
  else if (p && ts.isReturnStatement(p)) text = `return ${n.getText(sf)}`;
  else if (p && ts.isExpressionStatement(p)) text = n.getText(sf);
  else text = `${p ? ts.SyntaxKind[p.kind] : "SourceFile"}: ${n.getText(sf)}`;
  return { text: text.replace(/\s+/g, " ").trim(), at };
}

/**
 * Every read of a `method` property anywhere in the file (dot, bracket with the
 * literal key, or a binding), and, inside the dispatch scopes, every reference
 * to a tracked request object or to a name bound from a method read.
 */
function methodReads(sf: ts.SourceFile, scopes: ReadonlyArray<{ node: ts.Node; tracked: readonly string[] }>): MethodRead[] {
  const reads: MethodRead[] = [];
  const add = (node: ts.Node) => {
    const c = contextOf(node, sf);
    reads.push({ line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, context: c.text, at: c.at });
  };
  const aliasesIn = new Map<ts.Node, Set<string>>();
  const scopeOf = (n: ts.Node) => scopes.find((s) => n.pos >= s.node.pos && n.end <= s.node.end);
  walk(sf, (n) => {
    const isMethodName = (x: ts.Node | undefined) =>
      !!x && ((ts.isIdentifier(x) && x.text === "method") || (isStringLiteral(x) && x.text === "method"));
    let hit = false;
    if (ts.isPropertyAccessExpression(n) && n.name.text === "method") hit = true;
    if (ts.isElementAccessExpression(n) && isStringLiteral(n.argumentExpression) && n.argumentExpression.text === "method") hit = true;
    if (ts.isBindingElement(n) && (n.propertyName ? isMethodName(n.propertyName) : isMethodName(n.name))) hit = true;
    if (!hit) return;
    add(n);
    // A name bound from a method read is followed like the request object.
    const scope = scopeOf(n);
    if (!scope) return;
    let bound: string | undefined;
    if (ts.isBindingElement(n) && ts.isIdentifier(n.name)) bound = n.name.text;
    else {
      let up: ts.Node = n;
      while (up.parent && ts.isExpression(up.parent) && !ts.isFunctionLike(up.parent)) up = up.parent;
      if (up.parent && ts.isVariableDeclaration(up.parent) && ts.isIdentifier(up.parent.name)) bound = up.parent.name.text;
    }
    if (bound) {
      const set = aliasesIn.get(scope.node) ?? new Set<string>();
      set.add(bound);
      aliasesIn.set(scope.node, set);
    }
  });
  for (const scope of scopes) {
    const names = new Set([...scope.tracked, ...(aliasesIn.get(scope.node) ?? [])]);
    walk(scope.node, (n) => {
      if (!ts.isIdentifier(n) || !names.has(n.text) || isDeclarationName(n)) return;
      add(n);
    });
  }
  return reads;
}

/**
 * Check every method read against the enumerated shapes. A read no shape names,
 * or a shape found more or fewer times than declared, fails as an
 * unrecognized dispatch shape; the reader is never widened to admit it.
 */
function checkDispatchShapes(reads: readonly MethodRead[], shapes: readonly DispatchShape[], file: string): Map<string, { context: string; line: number }[]> {
  const places = new Map<string, Map<ts.Node, { context: string; line: number }>>();
  for (const r of reads) {
    const shape = shapes.find((s) => (typeof s.context === "string" ? s.context === r.context : s.context.test(r.context)));
    if (!shape) throw new SurfaceCensusError("unrecognized-dispatch-shape", `unrecognized dispatch shape ${file}:${r.line}: ${r.context}`);
    const m = places.get(shape.id) ?? new Map<ts.Node, { context: string; line: number }>();
    if (!m.has(r.at)) m.set(r.at, { context: r.context, line: r.line });
    places.set(shape.id, m);
  }
  for (const s of shapes) {
    const n = places.get(s.id)?.size ?? 0;
    if (s.count === "per-method" ? n === 0 : n !== s.count) {
      throw new SurfaceCensusError("unrecognized-dispatch-shape", `unrecognized dispatch shape ${file}: ${s.id} occurs ${n} times, expected ${s.count === "per-method" ? "at least 1" : s.count}`);
    }
  }
  return new Map([...places].map(([id, m]) => [id, [...m.values()]]));
}

/**
 * The native MCP JSON-RPC dispatch: the string cases of the one
 * `switch (rpcMethod)` in mcpHandler. Every method read in the file must be one
 * of NATIVE_DISPATCH_SHAPES.
 */
export function nativeDispatchMethods(source: string, file: string): { methods: string[]; hasDefault: boolean } {
  const sf = parse(source, file);
  const handlers: ts.FunctionDeclaration[] = [];
  walk(sf, (n) => {
    if (ts.isFunctionDeclaration(n) && n.name?.text === "mcpHandler" && n.body) handlers.push(n);
  });
  if (handlers.length !== 1) throw new SurfaceCensusError("native-dispatch-unreadable", `${file}: expected one mcpHandler function, found ${handlers.length}`);
  checkDispatchShapes(methodReads(sf, [{ node: handlers[0], tracked: ["msg"] }]), NATIVE_DISPATCH_SHAPES, file);
  const switches: ts.SwitchStatement[] = [];
  walk(handlers[0], (n) => {
    if (ts.isSwitchStatement(n) && ts.isIdentifier(n.expression) && n.expression.text === "rpcMethod") switches.push(n);
  });
  const methods: { method: string; line: number }[] = [];
  let hasDefault = false;
  for (const clause of switches[0].caseBlock.clauses) {
    if (ts.isDefaultClause(clause)) hasDefault = true;
    else if (isStringLiteral(clause.expression)) methods.push({ method: clause.expression.text, line: sf.getLineAndCharacterOfPosition(clause.getStart(sf)).line + 1 });
    else throw new SurfaceCensusError("native-dispatch-unreadable", `${file}: a case label is not a string literal: ${clause.expression.getText(sf)}`);
  }
  if (methods.length === 0) throw new SurfaceCensusError("native-dispatch-unreadable", `${file}: the switch has no method case`);
  return { methods: uniqueBranches(methods, file), hasDefault };
}

/**
 * The method names of the dispatch branches, sorted. A second literal branch
 * for the same method name fails: the census cannot attribute that method to
 * exactly one handler, so the two are never merged.
 */
function uniqueBranches(branches: readonly { method: string; line: number }[], file: string): string[] {
  const first = new Map<string, number>();
  for (const b of branches) {
    const at = first.get(b.method);
    if (at !== undefined) {
      throw new SurfaceCensusError("duplicate-dispatch-branch", `duplicate dispatch branch ${b.method}: ${file}:${at} and ${file}:${b.line}`);
    }
    first.set(b.method, b.line);
  }
  return [...first.keys()].sort();
}

/**
 * The A2A dispatch: the literal `body.method === "<method>"` branches of
 * A2AAdapter.post. Every method read in the file must be one of
 * A2A_DISPATCH_SHAPES.
 */
export function a2aDispatchMethods(source: string, file: string): string[] {
  const sf = parse(source, file);
  const posts: ts.MethodDeclaration[] = [];
  const connects: ts.FunctionExpression[] = [];
  walk(sf, (n) => {
    if (ts.isClassDeclaration(n) && n.name?.text === "A2AAdapter") {
      for (const m of n.members) if (ts.isMethodDeclaration(m) && m.name.getText(sf) === "post" && m.body) posts.push(m);
    }
    if (
      ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(n.left) && n.left.getText(sf) === "A2AAdapter.connect" && ts.isFunctionExpression(n.right)
    ) connects.push(n.right);
  });
  if (posts.length !== 1) throw new SurfaceCensusError("a2a-dispatch-unreadable", `${file}: expected one A2AAdapter post method, found ${posts.length}`);
  if (connects.length !== 1) throw new SurfaceCensusError("a2a-dispatch-unreadable", `${file}: expected one assigned A2AAdapter.connect, found ${connects.length}`);
  const places = checkDispatchShapes(
    methodReads(sf, [{ node: posts[0], tracked: ["content", "body"] }, { node: connects[0], tracked: ["body"] }]),
    A2A_DISPATCH_SHAPES,
    file,
  );
  const branches = (places.get("post-method-branch") ?? [])
    .map((p) => ({ method: /^if \(body\.method === "([^"\\]+)"\)$/.exec(p.context)![1], line: p.line }))
    .sort((x, y) => x.line - y.line);
  return uniqueBranches(branches, file);
}

/** A statement that always leaves the function: a return or throw, or a block whose last statement is one. */
function terminates(s: ts.Statement): boolean {
  if (ts.isReturnStatement(s) || ts.isThrowStatement(s)) return true;
  if (!ts.isBlock(s) || s.statements.length === 0) return false;
  const last = s.statements[s.statements.length - 1];
  return ts.isReturnStatement(last) || ts.isThrowStatement(last);
}

/**
 * The OAuth dependency's MCP action dispatch: `action === "<literal>"` branches
 * in handleMCPPost and handleMCPGet, and whether each is gated on the MCP
 * configuration being enabled: the function's first statement is
 * `if (!mcpConfig.enabled)` with no else, and its branch returns or throws.
 */
export function oauthDispatchActions(source: string, file: string): { actions: string[]; gated: Record<string, boolean> } {
  const sf = parse(source, file);
  const fns = new Map<string, ts.FunctionDeclaration>();
  walk(sf, (n) => {
    if (ts.isFunctionDeclaration(n) && n.name && (n.name.text === "handleMCPPost" || n.name.text === "handleMCPGet") && n.body) {
      if (fns.has(n.name.text)) throw new SurfaceCensusError("oauth-dispatch-unreadable", `${file}: ${n.name.text} is declared twice`);
      fns.set(n.name.text, n);
    }
  });
  const actions: string[] = [];
  const gated: Record<string, boolean> = {};
  for (const [name, verb] of [["handleMCPPost", "POST"], ["handleMCPGet", "GET"]] as const) {
    const fn = fns.get(name);
    if (!fn || !fn.body) throw new SurfaceCensusError("oauth-dispatch-unreadable", `${file}: ${name} not found`);
    const stray: string[] = [];
    const found: string[] = [];
    walk(fn.body, (n) => {
      if (!ts.isIdentifier(n) || n.text !== "action") return;
      const parent = n.parent;
      if (ts.isBinaryExpression(parent) && parent.left === n && parent.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken && isStringLiteral(parent.right)) {
        found.push(parent.right.text);
        return;
      }
      if (ts.isCallExpression(parent) && parent.arguments.includes(n as ts.Expression)) {
        stray.push(`passed on: ${parent.getText(sf).slice(0, 80)}`);
        return;
      }
      stray.push(parent.getText(sf).slice(0, 80));
    });
    if (stray.length > 0) throw new SurfaceCensusError("oauth-dispatch-unreadable", `${file}: ${name} uses action outside a literal branch: ${stray.join("; ")}`);
    if (found.length === 0) throw new SurfaceCensusError("oauth-dispatch-unreadable", `${file}: ${name} has no action branch`);
    const first = fn.body.statements[0];
    const gate =
      !!first &&
      ts.isIfStatement(first) &&
      !first.elseStatement &&
      ts.isPrefixUnaryExpression(first.expression) &&
      first.expression.operator === ts.SyntaxKind.ExclamationToken &&
      /^mcpConfig\??\.enabled$/.test(first.expression.operand.getText(sf)) &&
      terminates(first.thenStatement);
    for (const a of found) {
      actions.push(`${verb} ${a}`);
      gated[`${verb} ${a}`] = gate;
    }
  }
  return { actions: [...new Set(actions)].sort(), gated };
}

// ─── Observation ─────────────────────────────────────────────────────────────

export interface SurfaceObservation {
  native: {
    /** The running native tool table's keys, with their entry integrity. */
    registered: Record<string, { defName: string | null; impl: boolean }>;
    /** tools/list per caller context. */
    advertised: Record<string, string[]>;
    /** tools/call selection answer per registered tool, plus "(unregistered)". */
    selected: Record<string, string>;
    methods: { methods: string[]; hasDefault: boolean };
    /** Answer per method, plus "(unlisted)". */
    methodWitness: Record<string, string>;
  };
  stdio: {
    descriptors: string[];
    exemptions: { registryOnly: string[]; adapterOnly: string[] };
    listed: string[];
    selected: Record<string, string>;
  };
  a2a: { methods: string[]; witness: Record<string, string> };
  oauth: {
    installed: Record<string, string>;
    actions: string[];
    gated: Record<string, boolean>;
    witness: Record<string, Record<string, string>>;
  };
  /** "<entry> <form> <credential>" → { answer, stored }. */
  refusals: Record<string, { answer: string; stored: "unchanged" | string }>;
}

const ISSUER = "https://census.flair.internal";
const RESOURCE = `${ISSUER}/mcp`;
const KID = "surface-census-key";
const ALL_SCOPES = "memory:read memory:write principal:read principal:admin";
const NO_TOOL_SCOPE = "census:none";

export const ENABLED_ENV: Record<string, string> = {
  FLAIR_MCP_OAUTH: "true",
  FLAIR_MCP_ISSUER: ISSUER,
  OAUTH_GITHUB_CLIENT_ID: "census-client",
  OAUTH_GITHUB_CLIENT_SECRET: "census-client-value",
  OAUTH_GITHUB_REDIRECT_URI: `${ISSUER}/oauth`,
};

/** The enabled provider configuration with MCP OAuth off: only the flag differs from ENABLED_ENV. */
export const FLAG_OFF_ENV: Record<string, string | undefined> = { ...ENABLED_ENV, FLAIR_MCP_OAUTH: undefined };

/** No provider configured and MCP OAuth off. */
export const DISABLED_ENV: Record<string, undefined> = Object.fromEntries(Object.keys(ENABLED_ENV).map((k) => [k, undefined]));

/** A compact, stable label for an HTTP JSON-RPC answer. */
export function rpcLabel(status: number, text: string): string {
  if (text === "") return `HTTP ${status} empty`;
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    return `HTTP ${status} text ${JSON.stringify(text.trim().slice(0, 40))}`;
  }
  if (body && typeof body === "object" && body.error && typeof body.error === "object") {
    return `HTTP ${status} error ${body.error.code} ${String(body.error.message ?? "").slice(0, 100)}`;
  }
  if (body && typeof body === "object" && "result" in body) {
    const r = body.result;
    if (r && typeof r === "object" && !Array.isArray(r)) {
      const keys = Object.keys(r).sort();
      if (typeof r.type === "string") return `HTTP ${status} result type ${r.type}`;
      return `HTTP ${status} result ${keys.length ? keys.join(",") : "(empty object)"}`;
    }
    return `HTTP ${status} result ${typeof r}`;
  }
  if (body && typeof body === "object" && typeof body.error === "string") {
    const detail = typeof body.error_description === "string" ? `: ${body.error_description.slice(0, 80)}` : "";
    return `HTTP ${status} ${body.error}${detail}`;
  }
  if (body && typeof body === "object" && typeof body.status === "number" && body.body && typeof body.body === "object") {
    return `HTTP ${status} body status ${body.status} ${String(body.body.error ?? "")}`.trimEnd();
  }
  if (body && typeof body === "object" && typeof body.code === "string") return `HTTP ${status} ${body.code}`;
  return `HTTP ${status} ${Array.isArray(body) ? "array" : typeof body}`;
}

/** An event-stream answer: the first data event, labelled like a JSON answer. */
export function eventStreamLabel(status: number, text: string): string {
  const data = text.split("\n").find((l) => l.startsWith("data:"));
  if (data === undefined) return `HTTP ${status} event-stream without a data event`;
  return `${rpcLabel(status, data.slice(5).trim())} (event-stream)`;
}

/** The outcome of a body read that the deadline ended before the server did. */
export function answerDeadlineLabel(status: number, deadlineMs: number): string {
  return `HTTP ${status} read deadline ${deadlineMs} ms`;
}

/** The outcome of an event-stream read that the deadline ended while the body was still open. */
export function eventStreamDeadlineLabel(status: number, deadlineMs: number): string {
  return `HTTP ${status} event-stream read deadline ${deadlineMs} ms`;
}

export interface AnswerBody {
  status: number;
  /** The bytes that arrived before the body ended or the deadline fired. */
  text: string;
  /** True when the deadline ended the read; `text` then holds a partial body. */
  timedOut: boolean;
}

/**
 * Read a response body with a deadline. A body that stays open (an SSE stream,
 * for example) is cancelled at the deadline and returned with `timedOut: true`,
 * so a caller reports a named outcome instead of waiting forever.
 */
export async function readAnswerBody(res: Response, deadlineMs = ANSWER_READ_DEADLINE_MS): Promise<AnswerBody> {
  if (!res.body) return { status: res.status, text: "", timedOut: false };
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let deadlineHit = false;
  let readFailed = false;
  let readError: unknown;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reading = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        // A clean end flushes the decoder, so an incomplete trailing sequence becomes U+FFFD as in Response.text(); a read the deadline cancelled stays partial.
        if (!deadlineHit) text += decoder.decode();
        return;
      }
      text += decoder.decode(value, { stream: true });
    }
  })()
    .catch((err) => {
      readFailed = true;
      readError = err;
    })
    .finally(() => {
      if (timer) clearTimeout(timer);
    });
  const deadline = new Promise<"deadline">((resolve) => {
    timer = setTimeout(() => resolve("deadline"), deadlineMs);
  });
  const outcome = await Promise.race([reading, deadline]);
  if (outcome === "deadline") {
    deadlineHit = true;
    // Start cancelling without awaiting it: the pending read ends at once, but a source's own cancel may never settle.
    reader.cancel().catch(() => undefined);
    await reading;
    return { status: res.status, text, timedOut: true };
  }
  if (readFailed) throw readError ?? new SurfaceCensusError("witness-unavailable", "the answer body read was rejected without a reason");
  return { status: res.status, text, timedOut: false };
}

/** Read an A2A answer, naming a stream that the deadline ended while it was still open. */
export async function readEventStreamAnswer(res: Response, deadlineMs = ANSWER_READ_DEADLINE_MS): Promise<string> {
  const body = await readAnswerBody(res, deadlineMs);
  if (body.timedOut) return eventStreamDeadlineLabel(body.status, deadlineMs);
  const contentType = res.headers.get("content-type") ?? "";
  return contentType.startsWith("text/event-stream") ? eventStreamLabel(body.status, body.text) : rpcLabel(body.status, body.text);
}

/** The answer a tools/call that selects a registered tool gives a token without its scope: the tool and the scope it names. */
export function selectionLabel(status: number, text: string): string {
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    return `HTTP ${status} non-JSON`;
  }
  const msg = String(body?.error?.message ?? "");
  const m = /^insufficient_scope: (\S+) requires the '([^']+)' scope/.exec(msg);
  if (status === 403 && m) return `insufficient_scope ${m[1]} ${m[2]}`;
  return rpcLabel(status, text);
}

interface NativeCaller {
  id: string;
  agent: string | null;
  sub: string;
}

async function adminOp(h: HarperInstance, op: Record<string, unknown>): Promise<Response> {
  assertOwnInstance(h);
  return fetch(h.opsURL, { method: "POST", headers: { "Content-Type": "application/json", Authorization: basicAuthOf(h) }, body: JSON.stringify(op) });
}

async function checkedOp(h: HarperInstance, op: Record<string, unknown>, deadlineMs: number): Promise<any> {
  const res = await adminOp(h, op);
  const body = await readAnswerBody(res, deadlineMs);
  if (body.timedOut) throw new SurfaceCensusError("witness-unavailable", `${op.operation} on ${String(op.table)} answer body ended at the ${deadlineMs} ms read deadline`);
  if (res.status !== 200) throw new SurfaceCensusError("witness-unavailable", `${op.operation} on ${String(op.table)} answered ${res.status}: ${body.text.slice(0, 300)}`);
  try {
    return JSON.parse(body.text);
  } catch {
    throw new SurfaceCensusError("witness-unavailable", `${op.operation} answered a body that is not JSON`);
  }
}

/** A subject's stored Soul rows; only an array answer counts. */
async function soulRows(h: HarperInstance, agentId: string, deadlineMs: number): Promise<string> {
  const rows = await checkedOp(h, {
    operation: "search_by_value", database: "flair", table: "Soul",
    search_attribute: "agentId", search_value: agentId, get_attributes: ["*"],
  }, deadlineMs);
  if (!Array.isArray(rows)) throw new SurfaceCensusError("witness-unavailable", "Soul read returned a non-array body");
  return JSON.stringify(rows.map((r) => ({ ...r, __updatedtime__: undefined })).sort((a, b) => String(a.id).localeCompare(String(b.id))));
}

/**
 * The field a reply violates, or undefined when it is a valid reply to
 * `expectedId`: `jsonrpc` is "2.0", `id` is the request's id, exactly one of
 * `result`/`error` is present, and an `error` is an object with an integer
 * `code` and a string `message`.
 */
export function jsonRpcReplyProblem(msg: any, expectedId: number): string | undefined {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return `the reply is ${JSON.stringify(msg)}, not a JSON-RPC object`;
  if (msg.jsonrpc !== "2.0") return `jsonrpc is ${JSON.stringify(msg.jsonrpc) ?? "absent"}, not "2.0"`;
  if (msg.id !== expectedId) return `id is ${JSON.stringify(msg.id) ?? "absent"}, not the request id ${expectedId}`;
  const hasResult = Object.prototype.hasOwnProperty.call(msg, "result");
  const hasError = Object.prototype.hasOwnProperty.call(msg, "error");
  if (hasResult && hasError) return "both result and error are present";
  if (!hasResult && !hasError) return "neither result nor error is present";
  if (hasError) {
    const e = msg.error;
    if (!e || typeof e !== "object" || Array.isArray(e)) return `error is ${JSON.stringify(e)}, not an object`;
    if (!Number.isInteger(e.code)) return `error.code is ${JSON.stringify(e.code) ?? "absent"}, not an integer`;
    if (typeof e.message !== "string") return `error.message is ${JSON.stringify(e.message) ?? "absent"}, not a string`;
  }
  return undefined;
}

interface StdioSessionOptions {
  /** Budget for one request; default STDIO_REQUEST_TIMEOUT_MS. Each session owns its value. */
  requestTimeoutMs?: number;
  /** How long close waits after SIGTERM before SIGKILL, and how long an exited child's stdout gets to close; default STDIO_EXIT_TIMEOUT_MS. */
  exitTimeoutMs?: number;
}

interface PendingRequest {
  id: number;
  method: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (msg: any) => void;
  reject: (err: Error) => void;
}

/**
 * One line-delimited JSON-RPC session over a stdio MCP server's stdin/stdout.
 * A child that exits early rejects every waiting request with
 * stdio-unavailable and its exit status; a malformed reply envelope is refused
 * by field; and close() resolves once an exit is recorded, rejecting when none
 * is after SIGTERM and then SIGKILL (each given the deadline).
 */
export class StdioSession {
  private buf = "";
  private nextId = 1;
  private waiting = new Map<number, PendingRequest>();
  private exited: { status: number | null; signal: string | null } | undefined;
  private exitWaiters: Array<() => void> = [];
  private closeWait: ReturnType<typeof setTimeout> | undefined;
  private closing: Promise<void> | undefined;
  private readonly requestTimeoutMs: number;
  private readonly exitTimeoutMs: number;
  stderr = "";

  constructor(private child: ChildProcessWithoutNullStreams, opts: StdioSessionOptions = {}) {
    this.requestTimeoutMs = opts.requestTimeoutMs ?? STDIO_REQUEST_TIMEOUT_MS;
    this.exitTimeoutMs = opts.exitTimeoutMs ?? STDIO_EXIT_TIMEOUT_MS;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onData(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c: string) => {
      if (this.stderr.length < 20_000) this.stderr += c;
    });
    // A child that exits early closes its stdin; the write's EPIPE must not crash the run.
    child.stdin.on("error", () => undefined);
    child.on("error", (err) => this.onError(err));
    // The session ends on close, emitted after the child's stdio streams close, so stdout data written before its exit is dispatched first.
    child.on("close", (status, signal) => this.onExit(status, signal));
    // A child whose stdout stays open after it exits still ends the session once the exit budget has passed.
    child.on("exit", (status, signal) => {
      if (this.exited || this.closeWait) return;
      this.closeWait = setTimeout(() => this.onExit(status, signal), this.exitTimeoutMs);
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get pendingCount(): number {
    return this.waiting.size;
  }

  get exitStatus(): { status: number | null; signal: string | null } | undefined {
    return this.exited;
  }

  /**
   * A process error (a failed kill, for example) rejects every waiting request
   * but does not record an exit. A child without a pid never spawned; its error
   * is recorded as its exit.
   */
  private onError(err: Error): void {
    if (this.child.pid === undefined) {
      this.onExit(null, null, err);
      return;
    }
    this.rejectWaiting(`stdio server failed: ${err.message}`);
  }

  private onExit(status: number | null, signal: string | null, err?: Error): void {
    clearTimeout(this.closeWait);
    if (!this.exited) this.exited = { status, signal };
    this.rejectWaiting(err ? `stdio server failed: ${err.message}` : `stdio server exited with status ${status ?? "none"}${signal ? ` (signal ${signal})` : ""}`);
    for (const wake of this.exitWaiters.splice(0)) wake();
  }

  private rejectWaiting(why: string): void {
    for (const p of [...this.waiting.values()]) {
      this.settle(p, new SurfaceCensusError("stdio-unavailable", `${why} before answering ${p.method}`));
    }
  }

  private settle(p: PendingRequest, err?: Error, msg?: any): void {
    clearTimeout(p.timer);
    this.waiting.delete(p.id);
    if (err) p.reject(err);
    else p.resolve(msg);
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    for (let nl = this.buf.indexOf("\n"); nl >= 0; nl = this.buf.indexOf("\n")) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      this.dispatch(msg);
    }
  }

  private dispatch(msg: any): void {
    // Server notifications carry no id and are not replies to a request.
    if (!msg || typeof msg !== "object" || Array.isArray(msg) || !Object.prototype.hasOwnProperty.call(msg, "id")) return;
    const pending = this.waiting.get(msg.id);
    if (!pending) {
      // A reply to an id this session issued and already settled (a duplicate or late reply) is ignored.
      if (Number.isInteger(msg.id) && msg.id >= 1 && msg.id < this.nextId) return;
      // A reply id this session never issued: name it against the oldest request still waiting.
      const oldest = [...this.waiting.values()].sort((a, b) => a.id - b.id)[0];
      if (!oldest) return;
      const problem = jsonRpcReplyProblem(msg, oldest.id) ?? "no reply id matched a request";
      this.settle(oldest, new SurfaceCensusError("stdio-unavailable", `${oldest.method} reply: ${problem}`));
      return;
    }
    const problem = jsonRpcReplyProblem(msg, pending.id);
    if (problem) this.settle(pending, new SurfaceCensusError("stdio-unavailable", `${pending.method} reply: ${problem}`));
    else this.settle(pending, undefined, msg);
  }

  request(method: string, params: unknown, timeoutMs = this.requestTimeoutMs): Promise<any> {
    if (this.exited) {
      const { status, signal } = this.exited;
      return Promise.reject(
        new SurfaceCensusError("stdio-unavailable", `stdio server exited with status ${status ?? "none"}${signal ? ` (signal ${signal})` : ""} before answering ${method}`),
      );
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const p = this.waiting.get(id);
        if (!p) return;
        this.settle(p, new SurfaceCensusError("stdio-unavailable", `${method} got no answer in ${timeoutMs} ms; stderr: ${this.stderr.slice(-400)}`));
      }, timeoutMs);
      this.waiting.set(id, { id, method, timer, resolve, reject });
      try {
        this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      } catch (err) {
        const p = this.waiting.get(id);
        if (p) this.settle(p, new SurfaceCensusError("stdio-unavailable", `${method} could not be written: ${(err as Error).message}`));
      }
    });
  }

  notify(method: string): void {
    if (this.exited) return;
    try {
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
    } catch {
      // The exit handler reports the child's state to any waiting request.
    }
  }

  /** Send SIGTERM and wait for exit, then SIGKILL and wait again. Idempotent. */
  close(): Promise<void> {
    if (!this.closing) this.closing = this.doClose();
    return this.closing;
  }

  private async doClose(): Promise<void> {
    for (const p of [...this.waiting.values()]) {
      this.settle(p, new SurfaceCensusError("stdio-unavailable", `stdio session closed before answering ${p.method}`));
    }
    if (this.exited) return;
    try {
      this.child.kill("SIGTERM");
    } catch {
      // The wait below decides whether the child exited.
    }
    if (await this.waitForExit(this.exitTimeoutMs)) return;
    try {
      this.child.kill("SIGKILL");
    } catch {
      // The wait below decides whether the child exited.
    }
    if (await this.waitForExit(this.exitTimeoutMs)) return;
    throw new SurfaceCensusError("stdio-unavailable", `stdio server did not exit after SIGKILL within ${this.exitTimeoutMs} ms`);
  }

  private waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.exited) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      this.exitWaiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }
}

/** A value of a type the schema property does not accept. */
function wrongTypeValue(prop: any): unknown {
  const t = Array.isArray(prop?.type) ? prop.type[0] : prop?.type;
  if (t === "string") return 12345;
  if (t === "number" || t === "integer" || t === "boolean" || t === "array" || t === "object") return "census-wrong-type";
  return undefined;
}

/** The text of a stdio tools/call answer, from a result or a JSON-RPC error. */
function stdioAnswerText(msg: any): { isError: boolean; text: string } {
  if (msg?.error) return { isError: true, text: `${msg.error.code} ${msg.error.message ?? ""}` };
  const parts = Array.isArray(msg?.result?.content) ? msg.result.content : [];
  return { isError: msg?.result?.isError === true, text: parts.map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("\n") };
}

/**
 * The answer a stdio tools/call gives a wrongly typed argument: the SDK finds
 * the registered tool by name and refuses the argument against that tool's
 * input schema, before its callback runs.
 */
export function stdioSelectionLabel(tool: string, msg: any): string {
  const { isError, text } = stdioAnswerText(msg);
  if (isError && text.includes(`Tool ${tool} not found`)) return "unknown tool refused";
  if (isError && text.includes(`Invalid arguments for tool ${tool}:`)) return "invalid arguments refused";
  return `${isError ? "error" : "result"} ${text.slice(0, 80)}`;
}

function refusalLabel(form: "native-text" | "native-structured" | "stdio-text", msg: any): string {
  if (form === "stdio-text") {
    const { isError, text } = stdioAnswerText(msg);
    const kind = /^(\w+):/.exec(text)?.[1] ?? "unclassified";
    return `${isError ? "isError" : "result"} ${kind} ${text.includes("soul_write_requires_operator") ? "soul_write_requires_operator" : text.slice(0, 60)}`;
  }
  const r = msg?.result;
  if (!r) return rpcLabel(200, JSON.stringify(msg));
  let content: any = form === "native-structured" ? r.structuredContent : undefined;
  if (form === "native-text") {
    try {
      content = JSON.parse(String(r.content?.[0]?.text ?? ""));
    } catch {
      return `${r.isError ? "isError" : "result"} text not JSON`;
    }
  }
  const err = String(content?.error ?? "");
  return `${r.isError ? "isError" : "result"} status ${content?.status} ${err.includes("soul_write_requires_operator") ? "soul_write_requires_operator" : err.slice(0, 60)}`;
}

export interface ObserveSurfaceOptions {
  /** The component root Harper runs (cwd). */
  root: string;
  /** Where the harper binary is resolved from; defaults to the lifecycle helper's own. */
  harperBinDir?: string;
  /** The stdio adapter package directory (its dist/ is spawned with node). */
  stdioPackageDir: string;
  /** The registration census manifest's shared layer bases (observeCensus normalizes with them). */
  bases: Record<string, string>;
  /** A scratch directory the caller owns and removes. */
  scratch: string;
  /** How long observeCensus waits for a settled snapshot; passed through to the lifecycle helper. */
  timeoutMs?: number;
  /**
   * Budget for one stdio JSON-RPC request in this observation; default
   * STDIO_REQUEST_TIMEOUT_MS (30_000 ms). Each call to observeSurface builds
   * its own session, so two observations in one run do not share a budget.
   */
  stdioRequestTimeoutMs?: number;
  /**
   * How long the stdio server gets to exit after SIGTERM before SIGKILL in this
   * observation; default STDIO_EXIT_TIMEOUT_MS (5_000 ms).
   */
  stdioExitTimeoutMs?: number;
  /** Deadline for reading the answer body of each HTTP request this module sends in this observation; default ANSWER_READ_DEADLINE_MS (10_000 ms). */
  readDeadlineMs?: number;
  /** The Harper lifecycle helpers this observation calls and the spawn that starts its stdio server; default the real ones. */
  lifecycle?: SurfaceLifecycle;
}

/** The Harper lifecycle helpers observeSurface calls, and the spawn that starts its stdio server. */
export interface SurfaceLifecycle {
  observeCensus: typeof observeCensus;
  startHarper: typeof startHarper;
  stopHarper: typeof stopHarper;
  /** Starts the stdio server; default node:child_process spawn. */
  spawnStdio?: (command: string, args: string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams;
}

const REAL_LIFECYCLE: SurfaceLifecycle = { observeCensus, startHarper, stopHarper };

/**
 * Boot the component in three states — provider configured with MCP OAuth
 * enabled (with the registry observer), the same provider configuration with
 * MCP OAuth off, and no provider configured with MCP OAuth off — and observe
 * every surface. Before this returns or throws, it asks every instance it
 * started to stop and awaits the stdio session's close (SIGTERM, then SIGKILL
 * after its deadline). When the observation fails and that close fails too,
 * it throws an AggregateError holding both, its message naming each.
 */
export async function observeSurface(opts: ObserveSurfaceOptions): Promise<SurfaceObservation> {
  const lifecycle = opts.lifecycle ?? REAL_LIFECYCLE;
  const { observeCensus, startHarper, stopHarper } = lifecycle;
  const spawnStdio = lifecycle.spawnStdio ?? spawn;
  const sfx = Date.now().toString(36);
  const enabled = await observeCensus({
    outDir: join(opts.scratch, "surface-snapshot"),
    root: opts.root,
    cwd: opts.root,
    harperBinDir: opts.harperBinDir,
    bases: opts.bases,
    serverEnv: { ...ENABLED_ENV },
    timeoutMs: opts.timeoutMs,
  });
  const h = enabled.instance;
  let enabledRunning = true;
  let child: ChildProcessWithoutNullStreams | undefined;
  let session: StdioSession | undefined;
  const readDeadlineMs = opts.readDeadlineMs ?? ANSWER_READ_DEADLINE_MS;
  const checked = (op: Record<string, unknown>) => checkedOp(h, op, readDeadlineMs);
  const soulsOf = (agentId: string) => soulRows(h, agentId, readDeadlineMs);
  try {
    assertOwnInstance(h);
    const nt = enabled.snapshot.nativeTools;
    if (!nt || !nt.tools) throw new SurfaceCensusError("native-tools-unavailable", nt?.error ?? "the registry observer recorded no native tool table");

    // Signing key and principals: two mapped OAuth subjects, one unmapped, one Ed25519 agent for stdio.
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    await checked({
      operation: "insert", database: "oauth", table: "harper_oauth_mcp_keys",
      records: [{ kid: KID, alg: "RS256", public_key_pem: publicKey, private_key_pem: privateKey, created_at: Math.floor(Date.now() / 1000) }],
    });
    const now = new Date().toISOString();
    const callers: NativeCaller[] = [
      { id: "unmapped-subject", agent: null, sub: `census-unmapped-${sfx}` },
      { id: "agent", agent: `census-agent-${sfx}`, sub: `census-agent-sub-${sfx}` },
      { id: "admin-agent", agent: `census-admin-${sfx}`, sub: `census-admin-sub-${sfx}` },
    ];
    for (const c of callers) {
      if (!c.agent) continue;
      await checked({
        operation: "insert", database: "flair", table: "Agent",
        records: [{ id: c.agent, name: c.agent, kind: "agent", type: "agent", role: c.id === "admin-agent" ? "admin" : "agent", status: "active", publicKey: `mcp-oauth:${c.sub}`, createdAt: now, updatedAt: now }],
      });
      await checked({
        operation: "insert", database: "flair", table: "Credential",
        records: [{ id: `cred-${c.agent}`, principalId: c.agent, kind: "idp", label: "surface census", status: "active", idpProvider: "surface-census-idp", idpSubject: c.sub, createdAt: now, lastUsedAt: now }],
      });
    }
    const ed = generateKeyPairSync("ed25519");
    const stdioAgent = `census-stdio-${sfx}`;
    const pubRaw = Buffer.from(ed.publicKey.export({ format: "jwk" }).x as string, "base64url");
    const seed = Buffer.from(ed.privateKey.export({ format: "jwk" }).d as string, "base64url");
    await checked({
      operation: "insert", database: "flair", table: "Agent",
      records: [{ id: stdioAgent, name: stdioAgent, kind: "agent", type: "agent", role: "agent", status: "active", publicKey: pubRaw.toString("base64"), createdAt: now, updatedAt: now }],
    });
    const keyPath = join(opts.scratch, `${stdioAgent}.key`);
    writeFileSync(keyPath, seed);
    chmodSync(keyPath, 0o600);

    const key = await importPKCS8(privateKey, "RS256");
    const mint = (sub: string, scope: string) =>
      new SignJWT({ client_id: "surface-census-client", scope })
        .setProtectedHeader({ alg: "RS256", kid: KID, typ: "at+jwt" })
        .setIssuer(ISSUER).setAudience(RESOURCE).setSubject(sub).setIssuedAt().setExpirationTime("10m")
        .sign(key);
    let rpcId = 0;
    const mcp = async (token: string, method: string, params?: unknown, notification = false) => {
      assertOwnInstance(h);
      const msg: Record<string, unknown> = { jsonrpc: "2.0", method };
      if (params !== undefined) msg.params = params;
      if (!notification) msg.id = ++rpcId;
      const res = await fetch(`${h.httpURL}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(msg),
      });
      const body = await readAnswerBody(res, readDeadlineMs);
      if (body.timedOut) throw new SurfaceCensusError("witness-unavailable", `${method} answer body ended at the ${readDeadlineMs} ms read deadline`);
      return { status: res.status, text: body.text };
    };

    // Native: advertised per caller.
    const advertised: Record<string, string[]> = {};
    for (const c of callers) {
      const reply = await mcp(await mint(c.sub, ALL_SCOPES), "tools/list");
      const body = JSON.parse(reply.text);
      if (reply.status !== 200 || !Array.isArray(body?.result?.tools)) {
        throw new SurfaceCensusError("witness-unavailable", `tools/list for ${c.id} answered ${rpcLabel(reply.status, reply.text)}`);
      }
      advertised[c.id] = body.result.tools.map((t: any) => String(t.name)).sort();
    }
    // Native: selection without execution (a token without the tool's scope).
    const agentCaller = callers[1];
    const noScope = await mint(agentCaller.sub, NO_TOOL_SCOPE);
    const selected: Record<string, string> = {};
    for (const name of [...Object.keys(nt.tools).sort(), "census_unregistered_tool"]) {
      const reply = await mcp(noScope, "tools/call", { name, arguments: {} });
      selected[name === "census_unregistered_tool" ? "(unregistered)" : name] = selectionLabel(reply.status, reply.text);
    }
    // Native: protocol methods, read from the built dispatch and each answered once.
    const methods = nativeDispatchMethods(readFileSync(join(opts.root, "dist/resources/mcp-handler.js"), "utf8"), "dist/resources/mcp-handler.js");
    const full = await mint(agentCaller.sub, ALL_SCOPES);
    const methodWitness: Record<string, string> = {};
    const methodRequest: Record<string, () => Promise<{ status: number; text: string }>> = {
      initialize: () => mcp(full, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "surface-census", version: "1" } }),
      "notifications/initialized": () => mcp(full, "notifications/initialized", undefined, true),
      ping: () => mcp(full, "ping"),
      "tools/list": () => mcp(full, "tools/list"),
      "tools/call": () => mcp(noScope, "tools/call", { name: "memory_search", arguments: {} }),
    };
    for (const m of methods.methods) {
      const req = methodRequest[m] ?? (() => mcp(full, m, {}));
      const r = await req();
      methodWitness[m] = rpcLabel(r.status, r.text);
    }
    const unlisted = await mcp(full, "census/unlisted-method", {});
    methodWitness["(unlisted)"] = rpcLabel(unlisted.status, unlisted.text);

    // Refusal witnesses: soul_set for each mapped credential kind, both native forms, storage unchanged.
    const refusals: SurfaceObservation["refusals"] = {};
    for (const c of callers.slice(1)) {
      const before = await soulsOf(c.agent!);
      const reply = await mcp(await mint(c.sub, ALL_SCOPES), "tools/call", { name: "soul_set", arguments: { key: "voice", value: `surface census ${sfx}` } });
      const after = await soulsOf(c.agent!);
      let msg: any;
      try {
        msg = JSON.parse(reply.text);
      } catch {
        msg = undefined;
      }
      for (const form of ["native-text", "native-structured"] as const) {
        refusals[`native-tool:soul_set ${form} ${c.id}`] = {
          answer: reply.status === 200 ? refusalLabel(form, msg) : rpcLabel(reply.status, reply.text),
          stored: before === after ? "unchanged" : `changed: ${after.slice(0, 200)}`,
        };
      }
    }

    // A2A: each branch reached once (message/stream again with an event-stream Accept), as the admin Basic caller, with parameters that stop before any write.
    const a2aMethods = a2aDispatchMethods(readFileSync(join(opts.root, "dist/resources/A2AAdapter.js"), "utf8"), "dist/resources/A2AAdapter.js");
    const a2a = async (method: string, accept = "application/json") => {
      assertOwnInstance(h);
      const res = await fetch(`${h.httpURL}/a2a`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: accept, Authorization: basicAuthOf(h) },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params: {} }),
      });
      return await readEventStreamAnswer(res, readDeadlineMs);
    };
    const a2aWitness: Record<string, string> = {};
    for (const m of a2aMethods) a2aWitness[m] = await a2a(m);
    a2aWitness["(unlisted)"] = await a2a("census/unlisted-method");
    a2aWitness["message/stream (event-stream accept)"] = await a2a("message/stream", "text/event-stream");

    // OAuth dependency actions, enabled state.
    const oauthSource = join(opts.root, "node_modules/@harperfast/oauth/dist/lib/mcp/index.js");
    const oauth = oauthDispatchActions(readFileSync(oauthSource, "utf8"), "@harperfast/oauth/dist/lib/mcp/index.js");
    const installed = { "@harperfast/oauth": String(JSON.parse(readFileSync(join(opts.root, "node_modules/@harperfast/oauth/package.json"), "utf8")).version) };
    const oauthWitness: Record<string, Record<string, string>> = {};
    const oauthCall = async (inst: HarperInstance, verbAction: string) => {
      assertOwnInstance(inst);
      const [verb, named] = verbAction.split(" ");
      const path = named === "(root)" ? "/oauth/" : `/oauth/mcp/${named === "(unlisted)" ? "census-unlisted" : named}`;
      const res = await fetch(`${inst.httpURL}${path}`, {
        method: verb,
        headers: verb === "POST" ? { "Content-Type": "application/json" } : {},
        body: verb === "POST" ? "{}" : undefined,
        redirect: "manual",
      });
      const body = await readAnswerBody(res, readDeadlineMs);
      return body.timedOut ? answerDeadlineLabel(res.status, readDeadlineMs) : rpcLabel(res.status, body.text);
    };
    for (const a of [...oauth.actions, "POST (unlisted)", "GET (unlisted)", "GET (root)"]) {
      oauthWitness[a] = { "enabled-state": await oauthCall(h, a) };
    }

    // Stdio: the adapter's descriptors, the running server's tools/list, selection, and the soul_set refusal.
    const descriptorsModule = await import(join(opts.stdioPackageDir, "dist/tool-descriptors/index.js"));
    const descriptors: string[] = descriptorsModule.STDIO_TOOL_DESCRIPTORS.map((d: any) => String(d.name)).sort();
    const exemptions = {
      registryOnly: [...descriptorsModule.SURFACE_EXEMPTIONS.registryOnly].map(String).sort(),
      adapterOnly: [...descriptorsModule.SURFACE_EXEMPTIONS.adapterOnly].map(String).sort(),
    };
    const schemas = new Map<string, any>(descriptorsModule.STDIO_TOOL_DESCRIPTORS.map((d: any) => [String(d.name), descriptorsModule.toStdioMcpToolDef(d).inputSchema]));
    child = spawnStdio("node", [join(opts.stdioPackageDir, "dist/index.js")], {
      cwd: opts.stdioPackageDir,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: opts.scratch,
        FLAIR_URL: h.httpURL,
        FLAIR_AGENT_ID: stdioAgent,
        FLAIR_KEY_PATH: keyPath,
        FLAIR_MCP_PARENT_POLL_MS: "30000",
      },
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 300_000,
    });
    const rpc = new StdioSession(child, { requestTimeoutMs: opts.stdioRequestTimeoutMs, exitTimeoutMs: opts.stdioExitTimeoutMs });
    session = rpc;
    const init = await rpc.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "surface-census", version: "1" } });
    if (!init?.result) throw new SurfaceCensusError("stdio-unavailable", `initialize answered ${JSON.stringify(init).slice(0, 300)}; stderr: ${rpc.stderr.slice(-400)}`);
    rpc.notify("notifications/initialized");
    const listed = await listStdioTools((params) => rpc.request("tools/list", params));
    const stdioSelected: Record<string, string> = {};
    for (const name of [...new Set([...descriptors, ...listed])].sort()) {
      const props = schemas.get(name)?.properties ?? {};
      const first = Object.keys(props).sort().find((p) => wrongTypeValue(props[p]) !== undefined);
      if (!first) {
        stdioSelected[name] = "no argument to refuse";
        continue;
      }
      const reply = await rpc.request("tools/call", { name, arguments: { [first]: wrongTypeValue(props[first]) } });
      stdioSelected[name] = stdioSelectionLabel(name, reply);
    }
    stdioSelected["(unregistered)"] = stdioSelectionLabel("census_unregistered_tool", await rpc.request("tools/call", { name: "census_unregistered_tool", arguments: {} }));
    {
      const before = await soulsOf(stdioAgent);
      const reply = await rpc.request("tools/call", { name: "soul_set", arguments: { key: "voice", value: `surface census stdio ${sfx}` } });
      const after = await soulsOf(stdioAgent);
      refusals["stdio-tool:soul_set stdio-text stdio-agent"] = {
        answer: refusalLabel("stdio-text", reply),
        stored: before === after ? "unchanged" : `changed: ${after.slice(0, 200)}`,
      };
    }
    await rpc.close();
    session = undefined;
    child = undefined;
    enabledRunning = false;
    await stopHarper(h);

    // OAuth dependency actions, the same provider configuration with MCP OAuth off.
    const flagOff = await startHarper({ cwd: opts.root, harperBinDir: opts.harperBinDir, serverEnv: withProductionAuth({ ...FLAG_OFF_ENV }) });
    try {
      assertOwnInstance(flagOff);
      await assertProductionAuth(flagOff);
      for (const a of Object.keys(oauthWitness)) oauthWitness[a]["flag-off-state"] = await oauthCall(flagOff, a);
    } finally {
      await stopHarper(flagOff);
    }

    // OAuth dependency actions, no provider configured and MCP OAuth off.
    const disabled = await startHarper({ cwd: opts.root, harperBinDir: opts.harperBinDir, serverEnv: withProductionAuth({ ...DISABLED_ENV }) });
    try {
      assertOwnInstance(disabled);
      await assertProductionAuth(disabled);
      for (const a of Object.keys(oauthWitness)) oauthWitness[a]["no-provider-state"] = await oauthCall(disabled, a);
      const res = await fetch(`${disabled.httpURL}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/list" }),
      });
      const body = await readAnswerBody(res, readDeadlineMs);
      methodWitness["(endpoint, disabled state)"] = body.timedOut ? answerDeadlineLabel(res.status, readDeadlineMs) : rpcLabel(res.status, body.text);
    } finally {
      await stopHarper(disabled);
    }

    return {
      native: { registered: nt.tools, advertised, selected, methods, methodWitness },
      stdio: { descriptors, exemptions, listed: [...new Set(listed)].sort(), selected: stdioSelected },
      a2a: { methods: a2aMethods, witness: a2aWitness },
      oauth: { installed, actions: oauth.actions, gated: oauth.gated, witness: oauthWitness },
      refusals,
    };
  } catch (err) {
    let closeFailure: unknown;
    if (session) {
      await session.close().catch((e: unknown) => {
        closeFailure = e;
      });
    }
    else if (child) {
      try {
        child.kill("SIGTERM");
      } catch {
        // The error rethrown below is the observation's outcome.
      }
    }
    if (enabledRunning) await stopHarper(h).catch(() => undefined);
    // A close that failed after the observation failed is reported with it; a failed close on the success path is the error itself.
    if (closeFailure !== undefined && closeFailure !== err) {
      const text = (e: unknown) => (e instanceof Error ? e.message : String(e));
      throw new AggregateError([err, closeFailure], `${text(err)}; the stdio session's close also failed: ${text(closeFailure)}`);
    }
    throw err;
  }
}

// ─── Comparison ──────────────────────────────────────────────────────────────

function entriesOf(m: SurfaceManifest, surface: Surface): Map<string, SurfaceEntry> {
  return new Map(
    Object.entries(m.entries)
      .filter(([, e]) => e.surface === surface)
      .map(([id, e]) => [id.slice(surface.length + 1), e]),
  );
}

function symmetric(diffs: string[], what: string, observed: readonly string[], expected: readonly string[]): void {
  for (const o of observed) if (!expected.includes(o)) diffs.push(`${what} ${o} is observed but not in the manifest`);
  for (const e of expected) if (!observed.includes(e)) diffs.push(`manifest ${what} ${e} is not observed`);
}

function witnessOf(d: Disposition | undefined): string | undefined {
  if (!d) return undefined;
  if (d.disposition === "exercised") return d.witness;
  if (d.disposition === "deferred") return d.witness;
  return undefined;
}

/** Every difference between the observed surfaces and the manifest, by name. */
export function compareSurface(o: SurfaceObservation, m: SurfaceManifest): string[] {
  const diffs: string[] = [];

  // Native tools: registered, advertised per caller, selected.
  const native = entriesOf(m, "native-tool");
  const registered = Object.keys(o.native.registered).sort();
  symmetric(diffs, "native tool", registered, [...native.keys()].sort());
  for (const name of registered) {
    const r = o.native.registered[name];
    if (r.defName !== name || !r.impl) diffs.push(`native tool ${name}: the registered entry's definition name is ${r.defName} and its implementation is ${r.impl ? "present" : "absent"}`);
  }
  for (const caller of Object.keys(m.callers).filter((c) => m.callers[c].transport === "native").sort()) {
    const listed = o.native.advertised[caller];
    if (!listed) {
      diffs.push(`native caller context ${caller} has no observed tools/list`);
      continue;
    }
    for (const name of listed) if (!registered.includes(name)) diffs.push(`native tool ${name} is advertised to ${caller} but is not registered`);
    for (const name of registered) {
      const expected = (native.get(name)?.advertisedTo ?? []).includes(caller);
      if (expected && !listed.includes(name)) diffs.push(`registered native tool ${name} is not advertised to ${caller}`);
      if (!expected && listed.includes(name)) diffs.push(`native tool ${name} is advertised to ${caller}, which the manifest does not list`);
    }
  }
  for (const [caller] of Object.entries(o.native.advertised)) {
    if (!Object.prototype.hasOwnProperty.call(m.callers, caller)) diffs.push(`caller context ${caller} is observed but not in the manifest`);
  }
  for (const name of registered) {
    const e = native.get(name);
    const want = e ? `insufficient_scope ${name} ${e.requiredScope}` : undefined;
    if (e && o.native.selected[name] !== want) diffs.push(`native tool ${name}: tools/call selection expected "${want}", observed "${o.native.selected[name] ?? "none"}"`);
  }
  if (o.native.selected["(unregistered)"] !== m.entries["native-method:tools/call"]?.selected) {
    diffs.push(`tools/call of an unregistered tool: expected "${m.entries["native-method:tools/call"]?.selected}", observed "${o.native.selected["(unregistered)"]}"`);
  }

  // Native JSON-RPC methods.
  const nm = entriesOf(m, "native-method");
  const listedMethods = [...nm.keys()].filter((k) => !k.startsWith("(")).sort();
  for (const k of o.native.methods.methods) if (!listedMethods.includes(k)) diffs.push(`native JSON-RPC method ${k} is dispatched but not in the manifest`);
  for (const k of listedMethods) if (!o.native.methods.methods.includes(k)) diffs.push(`manifest native JSON-RPC method ${k} is not dispatched`);
  if (!o.native.methods.hasDefault && nm.has("(unlisted)")) diffs.push("the native JSON-RPC dispatch has no default branch");
  for (const [k, e] of nm) {
    const want = witnessOf(e.forms.rpc);
    if (want !== undefined && o.native.methodWitness[k] !== want) diffs.push(`native JSON-RPC method ${k}: expected "${want}", observed "${o.native.methodWitness[k] ?? "none"}"`);
  }

  // Stdio tools.
  const stdio = entriesOf(m, "stdio-tool");
  for (const d of o.stdio.descriptors) if (!o.stdio.listed.includes(d)) diffs.push(`stdio descriptor ${d} is not registered by the running stdio server`);
  for (const l of o.stdio.listed) if (!o.stdio.descriptors.includes(l)) diffs.push(`the running stdio server registers ${l}, which no stdio descriptor declares`);
  symmetric(diffs, "stdio tool", o.stdio.listed, [...stdio.keys()].sort());
  for (const [name, e] of stdio) {
    if (o.stdio.selected[name] !== e.selected) diffs.push(`stdio tool ${name}: tools/call selection expected "${e.selected}", observed "${o.stdio.selected[name] ?? "none"}"`);
  }
  if (o.stdio.selected["(unregistered)"] !== "unknown tool refused") diffs.push(`stdio tools/call of an unregistered tool: observed "${o.stdio.selected["(unregistered)"]}"`);
  const nativeOnly = registered.filter((n) => !o.stdio.listed.includes(n));
  const stdioOnly = o.stdio.listed.filter((n) => !registered.includes(n));
  for (const n of nativeOnly) if (!o.stdio.exemptions.registryOnly.includes(n)) diffs.push(`tool ${n} is native-only but is not a declared registry-only exemption`);
  for (const n of o.stdio.exemptions.registryOnly) if (!nativeOnly.includes(n)) diffs.push(`registry-only exemption ${n} is not native-only`);
  for (const n of stdioOnly) if (!o.stdio.exemptions.adapterOnly.includes(n)) diffs.push(`tool ${n} is stdio-only but is not a declared adapter-only exemption`);
  for (const n of o.stdio.exemptions.adapterOnly) if (!stdioOnly.includes(n)) diffs.push(`adapter-only exemption ${n} is not stdio-only`);

  // A2A methods.
  const a2a = entriesOf(m, "a2a-method");
  const a2aListed = [...a2a.keys()].filter((k) => !k.startsWith("(")).sort();
  for (const k of o.a2a.methods) if (!a2aListed.includes(k)) diffs.push(`A2A method ${k} is dispatched but not in the manifest`);
  for (const k of a2aListed) if (!o.a2a.methods.includes(k)) diffs.push(`manifest A2A method ${k} is not dispatched`);
  for (const [k, e] of a2a) {
    const want = witnessOf(e.forms.rpc);
    if (want !== undefined && o.a2a.witness[k] !== want) diffs.push(`A2A method ${k}: expected "${want}", observed "${o.a2a.witness[k] ?? "none"}"`);
    if (e.selected !== undefined && o.a2a.witness[`${k} (event-stream accept)`] !== e.selected) {
      diffs.push(`A2A method ${k} with an event-stream Accept: expected "${e.selected}", observed "${o.a2a.witness[`${k} (event-stream accept)`] ?? "none"}"`);
    }
  }

  // OAuth dependency actions.
  for (const [pkg, version] of Object.entries(m.dependencies)) {
    if (o.oauth.installed[pkg] !== version) diffs.push(`dependency ${pkg}: expected ${version}, installed ${o.oauth.installed[pkg] ?? "none"}`);
  }
  const oa = entriesOf(m, "oauth-action");
  const oaListed = [...oa.keys()].filter((k) => !k.endsWith(")")).sort();
  for (const k of o.oauth.actions) if (!oaListed.includes(k)) diffs.push(`OAuth action ${k} is dispatched but not in the manifest`);
  for (const k of oaListed) if (!o.oauth.actions.includes(k)) diffs.push(`manifest OAuth action ${k} is not dispatched`);
  for (const k of o.oauth.actions) {
    if (!oa.has(k)) continue;
    const gate = oa.get(k)?.requiresMcpOauth === true;
    if (o.oauth.gated[k] !== gate) diffs.push(`OAuth action ${k}: answered only while MCP OAuth is enabled expected ${gate}, observed ${o.oauth.gated[k]}`);
  }
  for (const [k, e] of oa) {
    for (const state of SURFACE_FORMS["oauth-action"]) {
      const d = e.forms[state];
      const got = o.oauth.witness[k]?.[state];
      if (d?.disposition === "unwitnessed") {
        const like = o.oauth.witness[d.sameAs.replace(/^oauth-action:/, "")]?.[state];
        if (got === undefined || got !== like) {
          diffs.push(`OAuth action ${k} in the ${state} answers "${got ?? "none"}", not the answer of ${d.sameAs} ("${like ?? "none"}"): it is no longer unwitnessed`);
        }
        continue;
      }
      const want = witnessOf(d);
      if (want !== got) diffs.push(`OAuth action ${k} in the ${state}: expected "${want ?? "no witness"}", observed "${got ?? "none"}"`);
    }
  }

  // Refusal-only witnesses: each manifest case observed with its named answer and unchanged storage.
  for (const c of refusalCases(m)) {
    const key = `${c.id} ${c.form} ${c.credential}`;
    const got = o.refusals[key];
    if (!got) diffs.push(`refusal-only ${c.id} ${c.form} as ${c.credential} was not witnessed`);
    else {
      if (got.answer !== c.answer) diffs.push(`refusal-only ${c.id} ${c.form} as ${c.credential}: expected "${c.answer}", observed "${got.answer}"`);
      if (got.stored !== "unchanged") diffs.push(`refusal-only ${c.id} ${c.form} as ${c.credential}: stored state ${got.stored}`);
    }
  }
  for (const key of Object.keys(o.refusals)) {
    const [id, form, credential] = key.split(" ");
    if (!refusalCases(m).some((c) => c.id === id && c.form === form && c.credential === credential)) {
      diffs.push(`refusal ${id} ${form} as ${credential} is witnessed but the manifest does not mark it refusal-only`);
    }
  }
  return diffs;
}
