// The census-to-branch map of the surface-principal barrier (flair#2084):
// every census identity has an enforcing branch or a named exclusion, an
// identity the map cannot place is reported (fail-closed), every branch's
// source anchors are present and each test it names occurs, quoted, in its
// file. Also the step-4 pin
// that no public handler reads the caller's identity after the policy check
// has anonymized the request.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BRANCHES,
  EXCLUSIONS,
  INHERITS_SUBSCRIBE,
  branchesFor,
  censusIdentities,
  httpOrderHoldsTheBarrier,
  identityName,
  mapProblems,
} from "../helpers/surface-barrier-map";

const ROOT = join(import.meta.dir, "..", "..");
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");
const registration = JSON.parse(read("test/fixtures/registration-census-manifest.json"));
const surface = JSON.parse(read("test/fixtures/surface-census-manifest.json"));

function occurrences(text: string, needle: string): number {
  let n = 0;
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) n++;
  return n;
}

describe("the census-to-branch map", () => {
  test("map:every-census-identity-has-a-branch-or-a-named-exclusion", () => {
    const identities = censusIdentities(registration, surface);
    // The counts the manifests record today: 85 registrations, 2 state resources, 13 mounts, 55 protocol entries.
    expect(identities.length).toBe(85 + 2 + 13 + 55);
    expect(mapProblems(registration, surface)).toEqual([]);
  });

  test("map:fail-closed — an identity the map does not place is reported", () => {
    const reg = structuredClone(registration);
    const sur = structuredClone(surface);
    reg.resources.Widget = { category: "widget", static: [] };
    reg.resources.Gadget = { category: "resource", static: ["Gadget allowRead get"] };
    reg.resources.Ledger = { category: "table", static: ["Ledger subscribe=assigned"] };
    reg.states.enabled.mounts.http.push({ host: null, urlPath: "/side-door", order: ["jsResource"] });
    reg.states.disabled.mounts.http[0].order = ["flair-multi-worker-guard", "authentication", "flair-auth-middleware", "flair-principal-policy", "rest"];
    reg.states.enabled.resources.other = { category: "resource", static: ["Other subscribe=assigned"] };
    sur.entries["native-method:resources/list"] = { surface: "native-method" };
    sur.entries["grpc-method:Call"] = { surface: "grpc-method" };
    sur.entries["oauth-action:POST introspect"] = { surface: "oauth-action" };
    const problems = mapProblems(reg, sur);
    for (const name of [
      "registration:Widget", "registration:Gadget", "registration:Ledger",
      "state:enabled:mount:http:/side-door", "state:disabled:mount:http:(any path)", "state:enabled:resource:other",
      "surface:native-method:resources/list", "surface:grpc-method:Call", "surface:oauth-action:POST introspect",
    ]) {
      expect(problems.some((p) => p.startsWith(`${name}: UNMAPPED`))).toBe(true);
    }
    expect(problems.length).toBe(9);
  });

  test("map:every-branch-anchor-occurs-in-its-source", () => {
    const wrong: string[] = [];
    for (const [id, b] of Object.entries(BRANCHES)) {
      expect(b.anchors.length).toBeGreaterThan(0);
      for (const a of b.anchors) {
        const n = occurrences(read(a.file), a.text);
        if (n !== (a.count ?? 1)) wrong.push(`${id}: ${a.file} has ${n} of ${JSON.stringify(a.text)}, expected ${a.count ?? 1}`);
      }
    }
    for (const [name, { parent, anchor }] of Object.entries(INHERITS_SUBSCRIBE)) {
      if (occurrences(read(anchor.file), anchor.text) !== 1) wrong.push(`${name}: ${anchor.file} lacks ${anchor.text}`);
      if (!/(?:^|\s)subscribe=assigned(?:\s|$)/.test(String(registration.resources[parent]?.static?.[0] ?? ""))) wrong.push(`${name}: its parent ${parent} has no subscribe replacement`);
    }
    expect(wrong).toEqual([]);
  });

  test("map:every-branch-test-name-occurs-quoted-in-its-file, and a branch with none names the missing test", () => {
    const wrong: string[] = [];
    for (const [id, b] of Object.entries(BRANCHES)) {
      if (b.tests.length === 0 && !b.missing) wrong.push(`${id}: no test and no named missing test`);
      for (const t of b.tests) {
        const src = read(t.file);
        if (![`"${t.name}"`, `'${t.name}'`, `\`${t.name}\``].some((q) => src.includes(q))) wrong.push(`${id}: ${t.file} has no test named ${JSON.stringify(t.name)}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  test("map:every-branch-except-policy-core-and-admin-classification-is-reached-by-some-identity", () => {
    const reached = new Set<string>();
    for (const i of censusIdentities(registration, surface)) {
      const b = branchesFor(i);
      if (Array.isArray(b)) for (const id of b) reached.add(id);
    }
    // This check skips the shared decision and the admin classification.
    const underlying = new Set(["policy-core", "admin-classification"]);
    expect(Object.keys(BRANCHES).filter((id) => !reached.has(id) && !underlying.has(id))).toEqual([]);
    expect([...reached].filter((id) => id.startsWith("excluded:")).map((id) => id.slice(9)).filter((n) => !EXCLUSIONS[n])).toEqual([]);
  });

  test("map:the any-path HTTP order holds the barrier in every state", () => {
    for (const [state, s] of Object.entries<any>(registration.states)) {
      const anyPath = (s.mounts.http as any[]).filter((m) => m.urlPath === null);
      expect({ state, count: anyPath.length }).toEqual({ state, count: 1 });
      expect({ state, holds: httpOrderHoldsTheBarrier(anyPath[0].order) }).toEqual({ state, holds: true });
    }
    expect(httpOrderHoldsTheBarrier(["flair-auth-middleware", "flair-principal-policy", "authentication", "rest"])).toBe(false);
    expect(httpOrderHoldsTheBarrier(["flair-auth-middleware", "authentication", "rest", "flair-principal-policy"])).toBe(false);
  });

  test("map:identity names are unique", () => {
    const names = censusIdentities(registration, surface).map(identityName);
    expect(new Set(names).size).toBe(names.length);
  });
});

// ─── Step 4 pin: public handlers read no identity ──────────────────────────────

/**
 * The text of `method`'s body in `cls` (the class's first such member), found
 * by matching braces outside strings, template text and comments.
 */
function methodBody(src: string, cls: string, method: string): string {
  const head = new RegExp(`export class ${cls}\\b[^{]*\\{`).exec(src);
  if (!head) throw new Error(`no class ${cls}`);
  const classOpen = head.index + head[0].length - 1;
  const classBody = src.slice(classOpen, matchBrace(src, classOpen) + 1);
  const m = new RegExp(`\\n\\s*(?:static\\s+)?(?:async\\s+)?${method}\\s*\\(`).exec(classBody);
  if (!m) throw new Error(`no method ${cls}.${method}`);
  const paren = classOpen + m.index + m[0].length - 1;
  const close = matchBrace(src, paren);
  const open = src.indexOf("{", close);
  return src.slice(open, matchBrace(src, open) + 1);
}

/** The index of the bracket that closes the one at `open` (`{` or `(`). */
function matchBrace(src: string, open: number): number {
  const closer: Record<string, string> = { "{": "}", "(": ")", "[": "]" };
  const stack: string[] = [];
  let i = open;
  type Mode = "code" | "'" | '"' | "`";
  const modes: Mode[] = ["code"];
  while (i < src.length) {
    const c = src[i];
    const mode = modes[modes.length - 1];
    if (mode === "code") {
      if (c === "/" && src[i + 1] === "/") { i = src.indexOf("\n", i); if (i === -1) break; continue; }
      if (c === "/" && src[i + 1] === "*") { i = src.indexOf("*/", i) + 2; continue; }
      if (c === "'" || c === '"' || c === "`") { modes.push(c); i++; continue; }
      if (c === "{" || c === "(" || c === "[") stack.push(closer[c]);
      else if (c === "}" || c === ")" || c === "]") {
        if (c === "}" && stack[stack.length - 1] === "${") { stack.pop(); modes.pop(); i++; continue; }
        if (stack.pop() !== c) throw new Error(`unbalanced ${c} at ${i}`);
        if (stack.length === 0) return i;
      }
      i++;
      continue;
    }
    if (c === "\\") { i += 2; continue; }
    if (mode === "`" && c === "$" && src[i + 1] === "{") { stack.push("${"); modes.push("code"); i += 2; continue; }
    if (c === mode) modes.pop();
    i++;
  }
  throw new Error(`no closing bracket for ${open}`);
}

/** A read of the caller's identity: Harper's user, the gate's annotations, a resolution of either, or the credential headers. */
const IDENTITY_READ = /\.user\b|\btpsAgent\w*|x-tps-agent|\bresolveAgentAuth\b|\ballowVerified\b|\ballowAdmin\b|\bverifyAgentRequest\b|["']authorization["']|["']cookie["']/;

// The public operations of resources/auth-middleware.ts isPublicOperation, by the class that answers each.
const PUBLIC_HANDLERS: Array<{ file: string; cls: string; methods: string[] }> = [
  { file: "resources/health.ts", cls: "Health", methods: ["allowRead", "get"] },
  { file: "resources/AgentCard.ts", cls: "AgentCard", methods: ["allowRead", "get"] },
  { file: "resources/OAuth.ts", cls: "OAuthMetadata", methods: ["allowRead", "get"] },
  { file: "resources/A2AAdapter.ts", cls: "A2AAdapter", methods: ["allowRead", "get"] },
  { file: "resources/OAuth.ts", cls: "OAuthRegister", methods: ["allowCreate", "post"] },
  { file: "resources/OAuth.ts", cls: "OAuthRevoke", methods: ["allowCreate", "post"] },
];
// The helpers a public handler hands its request context to (each read for identity too).
const CONTEXT_HELPERS: Array<{ file: string; fn: string }> = [
  { file: "resources/path-id-rewrite.ts", fn: "refuseRewrittenAgentId" },
  { file: "resources/a2a-url.ts", fn: "resolvePublicBaseUrl" },
  { file: "resources/dcr-gate.ts", fn: "decideRegistration" },
  { file: "resources/dcr-gate.ts", fn: "presentedInitialAccessToken" },
];
// The rate limiter keys requests before Harper's authentication runs.
const RATE_LIMIT_FILES = ["resources/rate-limit.ts", "resources/rate-limiter.ts"];

/** The body of the exported function `fn`. */
function functionBody(src: string, fn: string): string {
  const at = src.indexOf(`export function ${fn}(`);
  if (at === -1) throw new Error(`no function ${fn}`);
  const close = matchBrace(src, src.indexOf("(", at));
  const open = src.indexOf("{", close);
  return src.slice(open, matchBrace(src, open) + 1);
}

describe("pin: public handlers read no identity after anonymizeRequest", () => {
  test("pin:public-handlers-read-no-identity", () => {
    const reads: string[] = [];
    for (const h of PUBLIC_HANDLERS) {
      const src = read(h.file);
      for (const method of h.methods) {
        const body = methodBody(src, h.cls, method);
        const m = IDENTITY_READ.exec(body);
        if (m) reads.push(`${h.cls}.${method} reads ${m[0]}`);
        // A handler that names getContext must also call a helper read below.
        if (/\bgetContext\b/.test(body) && !CONTEXT_HELPERS.some((c) => body.includes(`${c.fn}(`))) reads.push(`${h.cls}.${method} takes its context for an unscanned use`);
      }
    }
    for (const c of CONTEXT_HELPERS) {
      const m = IDENTITY_READ.exec(functionBody(read(c.file), c.fn));
      if (m) reads.push(`${c.fn} reads ${m[0]}`);
    }
    for (const file of RATE_LIMIT_FILES) {
      const m = IDENTITY_READ.exec(read(file).replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, ""));
      if (m) reads.push(`${file} reads ${m[0]}`);
    }
    expect(reads).toEqual([]);
  });

  test("pin:each public-operation path in the gate maps to a scanned handler class", () => {
    const src = read("resources/auth-middleware.ts");
    const fn = src.slice(src.indexOf("function isPublicOperation("), src.indexOf("function harperAuthenticatedUser("));
    const paths = new Set([...fn.matchAll(/"(\/[A-Za-z0-9._/-]*)"/g)].map((m) => m[1].replace(/\/$/, "")));
    const classes = new Set(PUBLIC_HANDLERS.map((h) => h.cls));
    const unscanned: string[] = [];
    for (const p of paths) {
      const name = p.split("/")[1];
      // /.well-known/oauth-authorization-server is served on its own mount, by OAuthMetadata's document.
      const cls = p === "/.well-known/oauth-authorization-server" ? "OAuthMetadata" : name === "health" ? "Health" : name === "a2a" ? "A2AAdapter" : name;
      if (!classes.has(cls)) unscanned.push(p);
    }
    expect(unscanned).toEqual([]);
    expect(paths.size).toBeGreaterThanOrEqual(9);
  });

  test("pin:the identity scan fires on a handler that reads the caller (known-present control)", () => {
    // A2AAdapter.post (POST /a2a, not a public operation) reads the gate's annotation.
    expect(IDENTITY_READ.exec(methodBody(read("resources/A2AAdapter.ts"), "A2AAdapter", "post"))?.[0]).toBe("tpsAgent");
    // A method body ends at its own closing brace, not the class's.
    const health = methodBody(read("resources/health.ts"), "Health", "get");
    expect(health.startsWith("{") && health.endsWith("}") && !health.includes("class HealthDetail")).toBe(true);
  });
});
