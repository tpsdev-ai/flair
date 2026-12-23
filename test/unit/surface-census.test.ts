// Unit checks for the protocol surface census helpers
// (test/helpers/surface-census.ts). The real-Harper and stdio comparison lives
// in test/integration/surface-census.test.ts.
import { describe, expect, test } from "bun:test";
import { spawn, ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import {
  A2A_DISPATCH_SHAPES,
  NATIVE_DISPATCH_SHAPES,
  STDIO_LIST_PAGES,
  SURFACE_FORMS,
  StdioSession,
  SurfaceCensusError,
  a2aDispatchMethods,
  compareSurface,
  coverageContractDiffs,
  eventStreamLabel,
  listStdioTools,
  nativeDispatchMethods,
  oauthDispatchActions,
  observeSurface,
  readAnswerBody,
  readEventStreamAnswer,
  refusalCases,
  rpcLabel,
  selectionLabel,
  stdioSelectionLabel,
  type SurfaceLifecycle,
  type SurfaceManifest,
  type SurfaceObservation,
} from "../helpers/surface-census";
import type { HarperInstance } from "../helpers/harper-lifecycle";
import { PRODUCTION_AUTHENTICATION } from "../helpers/production-auth";

const REPO = join(import.meta.dir, "..", "..");
const MANIFEST_TEXT = readFileSync(join(REPO, "test", "fixtures", "surface-census-manifest.json"), "utf8");
const manifest = (): SurfaceManifest => JSON.parse(MANIFEST_TEXT);

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof SurfaceCensusError) return err.code;
    throw err;
  }
  return "no error";
}

/** The observation a running application that matches the manifest would give. */
function observationFrom(m: SurfaceManifest): SurfaceObservation {
  const of = (surface: string) =>
    Object.entries(m.entries)
      .filter(([, e]) => e.surface === surface)
      .map(([id, e]) => [id.slice(surface.length + 1), e] as const);
  const witness = (d: any) => d?.witness;
  const stateWitness = (e: any, state: string): string | undefined => {
    const d = e.forms[state];
    return d?.disposition === "unwitnessed" ? witness(m.entries[d.sameAs]?.forms[state]) : witness(d);
  };
  const native = of("native-tool");
  const stdio = of("stdio-tool");
  const nativeNames = native.map(([n]) => n);
  const stdioNames = stdio.map(([n]) => n);
  const o: SurfaceObservation = {
    native: {
      registered: Object.fromEntries(nativeNames.map((n) => [n, { defName: n, impl: true }])),
      advertised: Object.fromEntries(
        Object.keys(m.callers)
          .filter((c) => m.callers[c].transport === "native")
          .map((c) => [c, native.filter(([, e]) => (e.advertisedTo ?? []).includes(c)).map(([n]) => n)]),
      ),
      selected: {
        ...Object.fromEntries(native.map(([n, e]) => [n, `insufficient_scope ${n} ${e.requiredScope}`])),
        "(unregistered)": m.entries["native-method:tools/call"].selected!,
      },
      methods: { methods: of("native-method").map(([k]) => k).filter((k) => !k.startsWith("(")), hasDefault: true },
      methodWitness: Object.fromEntries(of("native-method").map(([k, e]) => [k, witness(e.forms.rpc)])),
    },
    stdio: {
      descriptors: [...stdioNames],
      listed: [...stdioNames],
      exemptions: {
        registryOnly: nativeNames.filter((n) => !stdioNames.includes(n)),
        adapterOnly: stdioNames.filter((n) => !nativeNames.includes(n)),
      },
      selected: { ...Object.fromEntries(stdio.map(([n, e]) => [n, e.selected!])), "(unregistered)": "unknown tool refused" },
    },
    a2a: {
      methods: of("a2a-method").map(([k]) => k).filter((k) => !k.startsWith("(")),
      witness: Object.fromEntries(
        of("a2a-method").flatMap(([k, e]) => [
          [k, witness(e.forms.rpc)],
          ...(e.selected !== undefined ? [[`${k} (event-stream accept)`, e.selected]] : []),
        ]),
      ),
    },
    oauth: {
      installed: { ...m.dependencies },
      actions: of("oauth-action").map(([k]) => k).filter((k) => !k.endsWith(")")),
      gated: Object.fromEntries(of("oauth-action").filter(([k]) => !k.endsWith(")")).map(([k, e]) => [k, e.requiresMcpOauth === true])),
      witness: Object.fromEntries(
        of("oauth-action").map(([k, e]) => [k, Object.fromEntries(SURFACE_FORMS["oauth-action"].map((s) => [s, stateWitness(e, s)!]))]),
      ),
    },
    refusals: Object.fromEntries(refusalCases(m).map((c) => [`${c.id} ${c.form} ${c.credential}`, { answer: c.answer, stored: "unchanged" }])),
  };
  return o;
}

// Built-source fixtures for the dispatch readers and the stand-in component root.
const NATIVE = `
export async function mcpHandler(request) {
    const method = String(request?.method ?? "POST").toUpperCase();
    if (method !== "POST") {
        return rpcError(null, -32600, "method not allowed", 405);
    }
    let msg;
    try {
        const text = await readBodyCapped(request, MAX);
        msg = typeof text === "string" ? JSON.parse(text) : text;
    }
    catch (err) {
        return rpcError(null, -32700, "parse error: invalid JSON");
    }
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
        return rpcError(msg?.id ?? null, -32600, "invalid request: expected JSON-RPC 2.0");
    }
    const { id, method: rpcMethod, params } = msg;
    if (rpcMethod !== "tools/call" && (id !== undefined || rpcMethod === "initialize" || rpcMethod === "ping")) {
        const refusal = await preDispatchRefusal(request, id);
        if (refusal)
            return id === undefined ? { status: 200, headers: JSON_HEADERS, body: "" } : refusal;
    }
    switch (rpcMethod) {
        case "initialize":
            return rpcResult(id, {});
        case "ping":
            return rpcResult(id, {});
        default:
            return rpcError(id, -32601, \`method not found: \${rpcMethod}\`);
    }
}`;

const A2A = `
export class A2AAdapter extends Resource {
    async post(content, _context) {
        const body = content;
        if (!body || typeof body !== "object") {
            return rpcError(null, -32600, "Invalid Request");
        }
        if (body.jsonrpc !== "2.0" || typeof body.method !== "string") {
            return rpcError(body.id, -32600, "Invalid Request");
        }
        const id = body.id ?? null;
        const params = body.params ?? {};
        try {
            if (body.method === "message/send") {
                return one(id, params);
            }
            if (body.method === "tasks/get") {
                return two(id, params);
            }
            return rpcError(id, -32601, "Method not found");
        }
        catch (error) {
            return rpcError(id, -32000, "Server error");
        }
    }
}
A2AAdapter.connect = async function connect(target, _data, request) {
    let body;
    try {
        body = await request?.data;
    }
    catch {
        body = undefined;
    }
    if (request?.method === "POST" &&
        body && typeof body === "object" && !Array.isArray(body) &&
        typeof body.jsonrpc === "string" && typeof body.method === "string") {
        return this.post(target, body, request);
    }
    return Resource.connect.call(this, target, _data, request);
};`;

const OAUTH = `
export async function handleMCPPost(action, request, body, mcpConfig) {
  if (!mcpConfig?.enabled) { return { status: 404 }; }
  if (action === 'register') { return r(); }
  if (action === 'token') { return t(); }
  return { status: 404 };
}
export async function handleMCPGet(action, request, target, mcpConfig) {
  if (!mcpConfig?.enabled) { return { status: 404 }; }
  if (action === 'authorize') { return a(); }
  return { status: 404 };
}`;

describe("dispatch readers", () => {
  const SELECTOR = "    const { id, method: rpcMethod, params } = msg;\n";
  const before = (src: string, at: string, insert: string) => {
    if (src.split(at).length !== 2) throw new Error(`fixture anchor not unique: ${at}`);
    return src.replace(at, insert + at);
  };
  const messageOf = (fn: () => unknown): string => {
    try {
      fn();
    } catch (err) {
      return `${(err as SurfaceCensusError).code}: ${(err as Error).message}`;
    }
    return "no error";
  };

  test("the accepted native dispatch shapes are exactly the enumerated set", () => {
    expect(NATIVE_DISPATCH_SHAPES.map((s) => [s.id, String(s.context), s.count])).toEqual([
      ["http-verb", 'method = String(request?.method ?? "POST").toUpperCase()', 1],
      ["http-verb-guard", 'if (method !== "POST")', 1],
      ["message-parse", 'msg = typeof text === "string" ? JSON.parse(text) : text', 1],
      ["request-check", 'if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string")', 1],
      ["invalid-request-answer", 'return rpcError(msg?.id ?? null, -32600, "invalid request: expected JSON-RPC 2.0")', 1],
      ["method-selector", "{ id, method: rpcMethod, params } = msg", 1],
      ["policy-pre-dispatch-guard", 'if (rpcMethod !== "tools/call" && (id !== undefined || rpcMethod === "initialize" || rpcMethod === "ping"))', 1],
      ["method-switch", "switch (rpcMethod)", 1],
      ["unlisted-method-answer", "return rpcError(id, -32601, `method not found: ${rpcMethod}`)", 1],
    ]);
  });
  test("native methods are the string cases of the one rpcMethod switch", () => {
    expect(nativeDispatchMethods(NATIVE, "h.js")).toEqual({ methods: ["initialize", "ping"], hasDefault: true });
  });
  test("any other read of the native method fails as an unrecognized dispatch shape, with its line", () => {
    const line = NATIVE.slice(0, NATIVE.indexOf(SELECTOR)).split("\n").length;
    const cases: Record<string, string> = {
      bracket: '    if (msg["method"] === "extra") return rpcResult(msg.id, {});\n',
      "destructured name": '    const { method } = msg;\n',
      alias: "    const message = msg;\n",
      helper: "    route(msg);\n",
      spread: "    const copy = { ...msg };\n",
      "computed key": '    const key = "meth" + "od"; if (msg[key] === "extra") return 1;\n',
      "other property": '    if (request.body.method === "extra") return 1;\n',
    };
    for (const [name, insert] of Object.entries(cases)) {
      const msg = messageOf(() => nativeDispatchMethods(before(NATIVE, SELECTOR, insert), "h.js"));
      expect(msg, name).toStartWith(`unrecognized-dispatch-shape: surface census unavailable (unrecognized-dispatch-shape): unrecognized dispatch shape h.js:${line}: `);
    }
    const reused = messageOf(() => nativeDispatchMethods(NATIVE.replace("        case \"ping\":\n", "        case \"ping\":\n            if (rpcMethod) log(rpcMethod);\n"), "h.js"));
    expect(reused).toContain("unrecognized dispatch shape h.js:");
  });
  test("a second case for the same method fails as a duplicate branch, naming both lines", () => {
    const ping = '        case "ping":\n';
    const dup = NATIVE.replace(ping, ping + '            return rpcResult(id, {});\n        case "ping":\n');
    const lines = dup.split("\n").map((l, i) => (l === '        case "ping":' ? i + 1 : 0)).filter(Boolean);
    expect(lines.length).toBe(2);
    expect(messageOf(() => nativeDispatchMethods(dup, "h.js"))).toBe(
      `duplicate-dispatch-branch: surface census unavailable (duplicate-dispatch-branch): duplicate dispatch branch ping: h.js:${lines[0]} and h.js:${lines[1]}`,
    );
  });
  test("a missing or repeated accepted shape fails, and a structural change is refused by code", () => {
    expect(messageOf(() => nativeDispatchMethods(NATIVE.replace("    if (method !== \"POST\") {\n        return rpcError(null, -32600, \"method not allowed\", 405);\n    }\n", ""), "h.js"))).toContain("http-verb-guard occurs 0 times, expected 1");
    expect(codeOf(() => nativeDispatchMethods(NATIVE.replace('case "ping"', "case PING"), "h.js"))).toBe("native-dispatch-unreadable");
    expect(codeOf(() => nativeDispatchMethods(NATIVE.replace("mcpHandler", "otherHandler"), "h.js"))).toBe("native-dispatch-unreadable");
    expect(codeOf(() => nativeDispatchMethods(NATIVE + NATIVE, "h.js"))).toBe("native-dispatch-unreadable");
  });

  const FIRST_BRANCH = '            if (body.method === "message/send") {\n';

  test("the accepted A2A dispatch shapes are exactly the enumerated set", () => {
    expect(A2A_DISPATCH_SHAPES.map((s) => [s.id, String(s.context), s.count])).toEqual([
      ["post-message", "body = content", 1],
      ["post-object-check", 'if (!body || typeof body !== "object")', 1],
      ["post-request-check", 'if (body.jsonrpc !== "2.0" || typeof body.method !== "string")', 1],
      ["post-invalid-request-answer", 'return rpcError(body.id, -32600, "Invalid Request")', 1],
      ["post-id", "id = body.id ?? null", 1],
      ["post-params", "params = body.params ?? {}", 1],
      ["post-method-branch", String(/^if \(body\.method === "[^"\\]+"\)$/), "per-method"],
      ["connect-read", "body = await request?.data", 1],
      ["connect-unreadable", "body = undefined", 1],
      ["connect-forward-check", 'if (request?.method === "POST" && body && typeof body === "object" && !Array.isArray(body) && typeof body.jsonrpc === "string" && typeof body.method === "string")', 1],
      ["connect-forward", "return this.post(target, body, request)", 1],
    ]);
  });
  test("A2A methods are the literal body.method branches of post", () => {
    expect(a2aDispatchMethods(A2A, "a.js")).toEqual(["message/send", "tasks/get"]);
  });
  test("any other read of the A2A method fails as an unrecognized dispatch shape, with its line", () => {
    const line = A2A.slice(0, A2A.indexOf(FIRST_BRANCH)).split("\n").length;
    const cases: Record<string, string> = {
      bracket: '            if (body["method"] === "extra") return 1;\n',
      "destructured name": "            const { method } = body;\n",
      alias: "            const message = content;\n",
      helper: "            route(body);\n",
      spread: "            const copy = { ...body };\n",
      "computed key": '            const key = "method"; if (body[key] === "extra") return 1;\n',
      "non-literal branch": "            if (body.method === EXTRA) return 1;\n",
    };
    for (const [name, insert] of Object.entries(cases)) {
      const msg = messageOf(() => a2aDispatchMethods(before(A2A, FIRST_BRANCH, insert), "a.js"));
      expect(msg, name).toStartWith(`unrecognized-dispatch-shape: surface census unavailable (unrecognized-dispatch-shape): unrecognized dispatch shape a.js:${line}: `);
    }
  });
  test("a second branch for the same A2A method, before the real one, fails as a duplicate branch, naming both lines", () => {
    const real = '            if (body.method === "tasks/get") {\n';
    const dup = before(A2A, FIRST_BRANCH, '            if (body.method === "tasks/get") {\n                return rpcResult(id, {});\n            }\n');
    const lines = dup.split("\n").map((l, i) => (l + "\n" === real ? i + 1 : 0)).filter(Boolean);
    expect(lines.length).toBe(2);
    expect(messageOf(() => a2aDispatchMethods(dup, "a.js"))).toBe(
      `duplicate-dispatch-branch: surface census unavailable (duplicate-dispatch-branch): duplicate dispatch branch tasks/get: a.js:${lines[0]} and a.js:${lines[1]}`,
    );
  });
  test("a structural change to the A2A dispatch is refused by code", () => {
    expect(codeOf(() => a2aDispatchMethods(A2A.replace("async post", "async put"), "a.js"))).toBe("a2a-dispatch-unreadable");
    expect(codeOf(() => a2aDispatchMethods(A2A.replace("A2AAdapter.connect =", "Other.connect ="), "a.js"))).toBe("a2a-dispatch-unreadable");
    expect(messageOf(() => a2aDispatchMethods(A2A.replace(/            if \(body\.method === "[^"]+"\) \{\n[^\n]+\n            \}\n/g, ""), "a.js"))).toContain("post-method-branch occurs 0 times");
  });

  test("OAuth actions are the literal action branches, with the enabled-configuration gate", () => {
    expect(oauthDispatchActions(OAUTH, "o.js")).toEqual({
      actions: ["GET authorize", "POST register", "POST token"],
      gated: { "POST register": true, "POST token": true, "GET authorize": true },
    });
    const ungated = OAUTH.replace("if (!mcpConfig?.enabled) { return { status: 404 }; }\n  if (action === 'authorize')", "if (action === 'authorize')");
    expect(oauthDispatchActions(ungated, "o.js").gated["GET authorize"]).toBe(false);
    const fallsThrough = OAUTH.replace("if (!mcpConfig?.enabled) { return { status: 404 }; }\n  if (action === 'authorize')", "if (!mcpConfig?.enabled) { log('disabled'); }\n  if (action === 'authorize')");
    expect(oauthDispatchActions(fallsThrough, "o.js").gated["GET authorize"]).toBe(false);
  });
  test("an unreadable OAuth dispatch is refused by code", () => {
    expect(codeOf(() => oauthDispatchActions(OAUTH.replace("return { status: 404 };\n}\nexport async function handleMCPGet", "return other(action);\n}\nexport async function handleMCPGet"), "o.js"))).toBe("oauth-dispatch-unreadable");
    expect(codeOf(() => oauthDispatchActions(OAUTH.replace("handleMCPGet", "handleOther"), "o.js"))).toBe("oauth-dispatch-unreadable");
    expect(codeOf(() => oauthDispatchActions(OAUTH + OAUTH.split("export async function handleMCPGet")[0], "o.js"))).toBe("oauth-dispatch-unreadable");
  });
});

describe("stdio tool listing", () => {
  const pages = (n: number) => async ({ cursor }: { cursor?: string }) => {
    const page = cursor ? Number(cursor) : 0;
    return { result: { tools: [{ name: `tool_${page}` }], nextCursor: page + 1 < n ? String(page + 1) : undefined } };
  };
  test("every page is listed, and a nextCursor left after the last read page throws", async () => {
    expect(await listStdioTools(pages(STDIO_LIST_PAGES))).toHaveLength(STDIO_LIST_PAGES);
    let code = "no error";
    try {
      await listStdioTools(pages(STDIO_LIST_PAGES + 1));
    } catch (err) {
      if (!(err instanceof SurfaceCensusError)) throw err;
      code = err.code;
    }
    expect(code).toBe("stdio-unavailable");
  });
  const listingCode = async (page: unknown): Promise<string> => {
    try {
      await listStdioTools(async () => page);
    } catch (err) {
      if (!(err instanceof SurfaceCensusError)) throw err;
      return `${err.code}: ${err.message}`;
    }
    return "no error";
  };
  test("a nextCursor of 0 is refused, not taken as the last page", async () => {
    expect(await listingCode({ result: { tools: [{ name: "a" }], nextCursor: 0 } })).toMatch(/^stdio-unavailable: .*tools\/list page 1: nextCursor is 0,/);
  });
  test("an empty nextCursor is refused on the page that carries it", async () => {
    expect(await listingCode({ result: { tools: [{ name: "a" }], nextCursor: "" } })).toMatch(/^stdio-unavailable: .*tools\/list page 1: nextCursor is "",/);
  });
  test("a page whose tools is not an array is refused", async () => {
    expect(await listingCode({ result: { tools: "bad" } })).toMatch(/^stdio-unavailable: .*tools\/list page 1: tools is not an array/);
  });
  test("a listed tool with no name is refused", async () => {
    expect(await listingCode({ result: { tools: [{ name: "a" }, {}] } })).toMatch(/^stdio-unavailable: .*tools\/list page 1: tools\[1\]\.name is absent,/);
  });
  test("a listed tool with an empty name is refused", async () => {
    expect(await listingCode({ result: { tools: [{ name: "" }] } })).toMatch(/^stdio-unavailable: .*tools\/list page 1: tools\[0\]\.name is "",/);
  });
  test("a listed tool whose name is not a string is refused", async () => {
    expect(await listingCode({ result: { tools: [{ name: 5 }] } })).toMatch(/^stdio-unavailable: .*tools\/list page 1: tools\[0\]\.name is 5,/);
  });
});

describe("answer labels", () => {
  test("JSON-RPC, wrapped and plain answers", () => {
    expect(rpcLabel(200, "")).toBe("HTTP 200 empty");
    expect(rpcLabel(200, '{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"method not found: x"}}')).toBe("HTTP 200 error -32601 method not found: x");
    expect(rpcLabel(200, '{"jsonrpc":"2.0","id":1,"result":{}}')).toBe("HTTP 200 result (empty object)");
    expect(rpcLabel(200, '{"status":503,"body":{"error":"unavailable"}}')).toBe("HTTP 200 body status 503 unavailable");
    expect(rpcLabel(404, "Not found")).toBe('HTTP 404 text "Not found"');
    expect(eventStreamLabel(200, 'event: message\ndata: {"error":{"code":-32602,"message":"bad"}}\n\n')).toBe("HTTP 200 error -32602 bad (event-stream)");
  });
  test("selection answers name the tool", () => {
    expect(selectionLabel(403, JSON.stringify({ error: { code: -32001, message: "insufficient_scope: t requires the 'a:b' scope, which ..." } }))).toBe("insufficient_scope t a:b");
    const err = (text: string) => ({ result: { isError: true, content: [{ type: "text", text }] } });
    expect(stdioSelectionLabel("t", err("MCP error -32602: Tool t not found"))).toBe("unknown tool refused");
    expect(stdioSelectionLabel("t", err("MCP error -32602: Input validation error: Invalid arguments for tool t: x"))).toBe("invalid arguments refused");
    expect(stdioSelectionLabel("t", err("MCP error -32602: Input validation error: Invalid arguments for tool u: x"))).not.toBe("invalid arguments refused");
  });
});

describe("coverage contract", () => {
  test("the committed manifest gives every form a disposition", () => {
    expect(coverageContractDiffs(manifest())).toEqual([]);
  });
  test("a removed pinned refusal-only form is named, not read as exercised", () => {
    const m = manifest();
    delete m.entries["native-tool:soul_set"].forms["native-structured"];
    expect(coverageContractDiffs(m)).toEqual([
      "coverage entry native-tool:soul_set form native-structured has no disposition",
      "required refusal native-tool:soul_set native-structured is missing as refusal-only native-tool:soul_set native-structured (found no entry)",
    ]);
    const n = manifest();
    n.entries["stdio-tool:soul_set"].forms["stdio-text"] = { disposition: "exercised", witness: "ok" };
    expect(coverageContractDiffs(n)).toEqual(["required refusal stdio-tool:soul_set stdio-text is missing as refusal-only stdio-tool:soul_set stdio-text (found exercised)"]);
    const r = manifest();
    (r.entries["oauth-action:GET (root)"].forms["enabled-state"] as any).witness = "HTTP 200 result";
    expect(coverageContractDiffs(r)).toEqual([
      'required refusal oauth-root is not witnessed as "HTTP 404 Not found" by oauth-action:GET (root) enabled-state (found {"disposition":"exercised","witness":"HTTP 200 result"})',
    ]);
  });
  test("incomplete dispositions are named", () => {
    const m = manifest();
    const e = m.entries["native-tool:memory_get"];
    e.forms["native-text"] = { disposition: "deferred", reason: "" };
    e.forms["native-structured"] = { disposition: "refusal-only", credentials: ["nobody"], answer: "x", stored: "unchanged" };
    expect(coverageContractDiffs(m)).toEqual([
      "coverage entry native-tool:memory_get form native-text is deferred without a reason",
      'coverage entry native-tool:memory_get form native-structured is refusal-only for an unnamed credential kind ["nobody"]',
    ]);
  });
  test("refusal-only cases are enumerable per credential kind", () => {
    const cases = refusalCases(manifest()).map((c) => `${c.id} ${c.form} ${c.credential}`);
    expect(cases).toContain("native-tool:soul_set native-text agent");
    expect(cases).toContain("native-tool:soul_set native-structured admin-agent");
    expect(cases).toContain("stdio-tool:soul_set stdio-text stdio-agent");
  });
});

describe("surface comparison", () => {
  test("an observation that matches the manifest has no difference", () => {
    expect(compareSurface(observationFrom(manifest()), manifest())).toEqual([]);
  });
  test("a listed tool that is not registered is named", () => {
    const o = observationFrom(manifest());
    o.native.advertised.agent = [...o.native.advertised.agent, "phantom_tool"].sort();
    expect(compareSurface(o, manifest())).toEqual(["native tool phantom_tool is advertised to agent but is not registered"]);
  });
  test("a registered tool hidden from a caller is named with the caller", () => {
    const o = observationFrom(manifest());
    o.native.advertised["unmapped-subject"] = o.native.advertised["unmapped-subject"].filter((n) => n !== "memory_get");
    expect(compareSurface(o, manifest())).toEqual(["registered native tool memory_get is not advertised to unmapped-subject"]);
  });
  test("a stdio descriptor the running server does not register is named", () => {
    const o = observationFrom(manifest());
    o.stdio.listed = o.stdio.listed.filter((n) => n !== "memory_get");
    delete o.stdio.selected.memory_get;
    expect(compareSurface(o, manifest())).toContain("stdio descriptor memory_get is not registered by the running stdio server");
    expect(compareSurface(o, manifest())).toContain("manifest stdio tool memory_get is not observed");
  });
  test("an added native method and a removed A2A branch are named", () => {
    const o = observationFrom(manifest());
    o.native.methods.methods.push("extra/method");
    o.a2a.methods = o.a2a.methods.filter((k) => k !== "tasks/get");
    const diffs = compareSurface(o, manifest());
    expect(diffs).toContain("native JSON-RPC method extra/method is dispatched but not in the manifest");
    expect(diffs).toContain("manifest A2A method tasks/get is not dispatched");
  });
  test("an omitted or changed OAuth action is named", () => {
    const m = manifest();
    delete m.entries["oauth-action:POST confirm"];
    expect(compareSurface(observationFrom(manifest()), m)).toEqual(["OAuth action POST confirm is dispatched but not in the manifest"]);
    const o = observationFrom(manifest());
    o.oauth.gated["POST token"] = false;
    expect(compareSurface(o, manifest())).toEqual(["OAuth action POST token: answered only while MCP OAuth is enabled expected true, observed false"]);
  });
  test("an unwitnessed action that starts answering differently from its look-alike is named", () => {
    const o = observationFrom(manifest());
    expect(o.oauth.witness["POST register"]["enabled-state"]).toBe(o.oauth.witness["POST (unlisted)"]["enabled-state"]);
    o.oauth.witness["POST register"]["enabled-state"] = "HTTP 201 result client_id";
    expect(compareSurface(o, manifest())).toEqual([
      `OAuth action POST register in the enabled-state answers "HTTP 201 result client_id", not the answer of oauth-action:POST (unlisted) ("${o.oauth.witness["POST (unlisted)"]["enabled-state"]}"): it is no longer unwitnessed`,
    ]);
    const m = manifest();
    (m.entries["oauth-action:POST register"].forms["enabled-state"] as any).sameAs = "oauth-action:POST (missing)";
    expect(coverageContractDiffs(m)).toEqual(["coverage entry oauth-action:POST register form enabled-state answers like oauth-action:POST (missing), which is not an entry"]);
    (m.entries["oauth-action:POST register"].forms["enabled-state"] as any).sameAs = "oauth-action:POST register";
    expect(coverageContractDiffs(m)).toEqual(["coverage entry oauth-action:POST register form enabled-state answers like itself"]);
  });
  test("an action the MCP OAuth flag does not block, with the same provider configuration, is named", () => {
    const o = observationFrom(manifest());
    const enabled = o.oauth.witness["GET authorize"]["enabled-state"];
    expect(o.oauth.witness["GET authorize"]["flag-off-state"]).not.toBe(enabled);
    o.oauth.witness["GET authorize"]["flag-off-state"] = enabled;
    expect(compareSurface(o, manifest())).toEqual([
      `OAuth action GET authorize in the flag-off-state answers "${enabled}", not the answer of oauth-action:GET (unlisted) ("HTTP 404 Not found"): it is no longer unwitnessed`,
    ]);
    const m = manifest();
    m.entries["oauth-action:POST token"].forms["flag-off-state"] = { disposition: "exercised", witness: "HTTP 404 Not found" };
    expect(coverageContractDiffs(m)).toEqual(["coverage entry oauth-action:POST token requires MCP OAuth, but its flag-off-state does not answer like oauth-action:POST (unlisted)"]);
  });
  test("a refusal-only witness that changes storage or answers otherwise is named", () => {
    const o = observationFrom(manifest());
    o.refusals["stdio-tool:soul_set stdio-text stdio-agent"] = { answer: "result ok", stored: "changed: [...]" };
    expect(compareSurface(o, manifest())).toEqual([
      `refusal-only stdio-tool:soul_set stdio-text as stdio-agent: expected "${manifest().entries["stdio-tool:soul_set"].forms["stdio-text"].disposition === "refusal-only" ? (manifest().entries["stdio-tool:soul_set"].forms["stdio-text"] as any).answer : ""}", observed "result ok"`,
      "refusal-only stdio-tool:soul_set stdio-text as stdio-agent: stored state changed: [...]",
    ]);
  });
});

// ─── Stdio session and answer-read robustness ────────────────────────────────

const STUB_SPAWN_TIMEOUT_MS = 10_000;

/** A real child process that speaks just enough of the stdio protocol for one check. */
function stubServer(script: string): ChildProcessWithoutNullStreams {
  return spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"], timeout: STUB_SPAWN_TIMEOUT_MS });
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A stand-in child process: the test writes its stdout and emits its exit and close events in the order it chooses. */
function fakeChild(): ChildProcessWithoutNullStreams {
  const child = Object.assign(new EventEmitter(), {
    pid: -1,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: () => true,
  });
  return child as unknown as ChildProcessWithoutNullStreams;
}

function errorOf(p: Promise<unknown>): Promise<any> {
  return p.then(
    () => {
      throw new Error("the request resolved instead of failing");
    },
    (err) => err,
  );
}

describe("stdio session robustness", () => {
  test("a stdio server that exits early reports stdio-unavailable with its exit status", async () => {
    const session = new StdioSession(stubServer("process.exit(7);"), { requestTimeoutMs: 1_000, exitTimeoutMs: 200 });
    try {
      const err = await errorOf(session.request("initialize", {}));
      expect(err).toBeInstanceOf(SurfaceCensusError);
      expect(err.code).toBe("stdio-unavailable");
      expect(err.message).toContain("status 7");
      expect(err.message).toContain("initialize");
    } finally {
      await session.close().catch(() => undefined);
    }
  }, 10_000);

  test("a reply without jsonrpc is refused before the listing page is read", async () => {
    const session = new StdioSession(
      stubServer(`process.stdin.once("data", () => process.stdout.write(JSON.stringify({ id: 1, result: { tools: [] } }) + "\\n")); setInterval(() => {}, 1000);`),
      { requestTimeoutMs: 1_000, exitTimeoutMs: 200 },
    );
    try {
      const err = await errorOf(listStdioTools(() => session.request("tools/list", {})));
      expect(err).toBeInstanceOf(SurfaceCensusError);
      expect(err.code).toBe("stdio-unavailable");
      expect(err.message).toContain("jsonrpc is absent");
    } finally {
      await session.close().catch(() => undefined);
    }
  }, 10_000);

  test("a reply whose id is not the request id is refused by name", async () => {
    const session = new StdioSession(
      stubServer(`process.stdin.once("data", () => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [] } }) + "\\n")); setInterval(() => {}, 1000);`),
      { requestTimeoutMs: 1_000, exitTimeoutMs: 200 },
    );
    try {
      const err = await errorOf(listStdioTools(() => session.request("tools/list", {})));
      expect(err).toBeInstanceOf(SurfaceCensusError);
      expect(err.code).toBe("stdio-unavailable");
      expect(err.message).toContain("id is 2, not the request id 1");
    } finally {
      await session.close().catch(() => undefined);
    }
  }, 10_000);

  test("a reply with both result and error is refused by name", async () => {
    const session = new StdioSession(
      stubServer(
        `process.stdin.once("data", () => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] }, error: { code: -1, message: "both" } }) + "\\n")); setInterval(() => {}, 1000);`,
      ),
      { requestTimeoutMs: 1_000, exitTimeoutMs: 200 },
    );
    try {
      const err = await errorOf(listStdioTools(() => session.request("tools/list", {})));
      expect(err).toBeInstanceOf(SurfaceCensusError);
      expect(err.code).toBe("stdio-unavailable");
      expect(err.message).toContain("both result and error are present");
    } finally {
      await session.close().catch(() => undefined);
    }
  }, 10_000);

  test("a duplicate reply to a settled request is ignored, while a reply id never issued is still refused", async () => {
    const session = new StdioSession(
      stubServer(
        `let n = 0; process.stdin.on("data", (d) => { for (const line of String(d).split("\\n").filter(Boolean)) { const id = JSON.parse(line).id; n++; if (n === 1) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: {} }) + "\\n"); else if (n === 2) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }) + "\\n" + JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [{ name: "memory_search" }] } }) + "\\n"); else process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 7, result: {} }) + "\\n"); } }); setInterval(() => {}, 1000);`,
      ),
      { requestTimeoutMs: 1_000, exitTimeoutMs: 200 },
    );
    try {
      await session.request("initialize", {});
      expect(await listStdioTools((params) => session.request("tools/list", params))).toEqual(["memory_search"]);
      const err = await errorOf(session.request("tools/call", { name: "memory_search", arguments: {} }));
      expect(err).toBeInstanceOf(SurfaceCensusError);
      expect(err.code).toBe("stdio-unavailable");
      expect(err.message).toContain("tools/call reply: id is 7, not the request id 3");
    } finally {
      await session.close().catch(() => undefined);
    }
  }, 10_000);

  test("a reply with neither result nor error is refused by name", async () => {
    const session = new StdioSession(
      stubServer(`process.stdin.once("data", () => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1 }) + "\\n")); setInterval(() => {}, 1000);`),
      { requestTimeoutMs: 1_000, exitTimeoutMs: 200 },
    );
    try {
      const err = await errorOf(listStdioTools(() => session.request("tools/list", {})));
      expect(err).toBeInstanceOf(SurfaceCensusError);
      expect(err.code).toBe("stdio-unavailable");
      expect(err.message).toContain("neither result nor error is present");
    } finally {
      await session.close().catch(() => undefined);
    }
  }, 10_000);

  test("two sessions do not share a request budget", async () => {
    const slow = new StdioSession(stubServer("setInterval(() => {}, 1000);"), { requestTimeoutMs: 40, exitTimeoutMs: 200 });
    const quick = new StdioSession(
      stubServer(`process.stdin.once("data", () => setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }) + "\\n"), 80)); setInterval(() => {}, 1000);`),
      { requestTimeoutMs: 500, exitTimeoutMs: 200 },
    );
    const started = Date.now();
    try {
      const slowError = await errorOf(slow.request("initialize", {}));
      expect(slowError).toBeInstanceOf(SurfaceCensusError);
      expect(slowError.code).toBe("stdio-unavailable");
      // The slow session's 40 ms budget, not the quick session's 500 ms one.
      expect(Date.now() - started).toBeLessThan(200);
      const reply = await quick.request("initialize", {});
      expect(reply.result).toEqual({ ok: true });
      expect(Date.now() - started).toBeGreaterThanOrEqual(70);
    } finally {
      await slow.close().catch(() => undefined);
      await quick.close().catch(() => undefined);
    }
  }, 10_000);

  test("a timed-out stdio session is torn down before cleanup, leaving no rejection or child", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "flair-census-stub-"));
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const session = new StdioSession(stubServer("setInterval(() => {}, 1000);"), { requestTimeoutMs: 50, exitTimeoutMs: 200 });
    const pid = session.pid!;
    try {
      const err = await errorOf(session.request("initialize", {}));
      expect(err).toBeInstanceOf(SurfaceCensusError);
      expect(err.code).toBe("stdio-unavailable");
      expect(err.message).toContain("no answer in 50 ms");
      await session.close();
      expect(session.pendingCount).toBe(0);
      rmSync(scratch, { recursive: true, force: true });
      expect(isAlive(pid)).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      rmSync(scratch, { recursive: true, force: true });
      await session.close().catch(() => undefined);
    }
  }, 10_000);

  test("close returns only after the stdio server has exited", async () => {
    const child = stubServer("process.on('SIGTERM', () => setTimeout(() => process.exit(0), 100)); process.stdout.write('ready\\n'); setInterval(() => {}, 1000);");
    await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
    const session = new StdioSession(child, { exitTimeoutMs: 1_000 });
    const pid = session.pid!;
    const started = Date.now();
    await session.close();
    expect(Date.now() - started).toBeGreaterThanOrEqual(80);
    expect(isAlive(pid)).toBe(false);
  }, 10_000);

  test("close escalates to SIGKILL when the stdio server ignores SIGTERM", async () => {
    const child = stubServer("process.on('SIGTERM', () => process.stdout.write('sigterm\\n')); process.stdout.write('ready\\n'); setInterval(() => {}, 1000);");
    await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const session = new StdioSession(child, { exitTimeoutMs: 100 });
    const pid = session.pid!;
    let sigtermBeforeExit = false;
    child.stdout.on("data", (chunk) => {
      if (String(chunk).includes("sigterm") && session.exitStatus === undefined) sigtermBeforeExit = true;
    });
    const started = Date.now();
    try {
      await session.close();
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(80);
      expect(elapsed).toBeLessThan(3_000);
      expect(isAlive(pid)).toBe(false);
      expect(sigtermBeforeExit).toBe(true);
      expect(session.exitStatus?.signal).toBe("SIGKILL");
    } finally {
      if (isAlive(pid)) process.kill(pid, "SIGKILL");
      await exited;
    }
  }, 10_000);

  test("a process error rejects a waiting request without recording an exit", async () => {
    const child = stubServer("process.stdout.write('ready\\n'); setInterval(() => {}, 1000);");
    await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
    const session = new StdioSession(child, { requestTimeoutMs: 2_000, exitTimeoutMs: 1_000 });
    const pid = session.pid!;
    try {
      const waiting = errorOf(session.request("tools/list", {}));
      child.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM", syscall: "kill" }));
      const err = await waiting;
      expect(err).toBeInstanceOf(SurfaceCensusError);
      expect(err.code).toBe("stdio-unavailable");
      expect(err.message).toContain("stdio server failed: kill EPERM before answering tools/list");
      expect(session.exitStatus).toBeUndefined();
      expect(isAlive(pid)).toBe(true);
    } finally {
      await session.close().catch(() => undefined);
    }
  }, 10_000);

  test("a failed kill is not an exit: close rejects while the stdio server still runs", async () => {
    const child = stubServer("process.stdout.write('ready\\n'); setInterval(() => {}, 1000);");
    await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
    const session = new StdioSession(child, { exitTimeoutMs: 100 });
    const pid = session.pid!;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    // The kill fails the way Node reports one it cannot deliver: an "error" event, and the child keeps running.
    child.kill = () => {
      child.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM", syscall: "kill" }));
      return false;
    };
    try {
      const err = await errorOf(session.close());
      expect(err).toBeInstanceOf(SurfaceCensusError);
      expect(err.code).toBe("stdio-unavailable");
      expect(err.message).toContain("did not exit after SIGKILL within 100 ms");
      expect(session.exitStatus).toBeUndefined();
      expect(isAlive(pid)).toBe(true);
    } finally {
      if (isAlive(pid)) process.kill(pid, "SIGKILL");
      await exited;
    }
  }, 10_000);

  test("a stdio server that fails to spawn reports stdio-unavailable and close returns", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "flair-census-stub-"));
    try {
      const session = new StdioSession(
        spawn(join(scratch, "no-such-server"), [], { stdio: ["pipe", "pipe", "pipe"], timeout: STUB_SPAWN_TIMEOUT_MS }),
        { requestTimeoutMs: 1_000, exitTimeoutMs: 100 },
      );
      const err = await errorOf(session.request("initialize", {}));
      expect(err).toBeInstanceOf(SurfaceCensusError);
      expect(err.code).toBe("stdio-unavailable");
      expect(err.message).toContain("stdio server failed");
      await session.close();
      expect(session.exitStatus).toEqual({ status: null, signal: null });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 10_000);

  test("an error reply without an integer code or a string message is refused by field, never classified as a refusal", async () => {
    const invalid = "Invalid arguments for tool memory_search: query: expected string";
    const errors: unknown[] = [
      { message: invalid },
      { code: 1.5, message: invalid },
      { code: -32602 },
      { code: -32602, message: 7 },
      invalid,
      null,
      { code: -32602, message: invalid },
    ];
    const session = new StdioSession(
      stubServer(
        `const errors = ${JSON.stringify(errors)}; let n = 0; process.stdin.on("data", (d) => { for (const line of String(d).split("\\n").filter(Boolean)) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(line).id, error: errors[n++] }) + "\\n"); }); setInterval(() => {}, 1000);`,
      ),
      { requestTimeoutMs: 1_000, exitTimeoutMs: 200 },
    );
    try {
      const outcomes: string[] = [];
      for (let i = 0; i < errors.length; i++) {
        outcomes.push(
          await session.request("tools/call", { name: "memory_search", arguments: { query: 12345 } }).then(
            (msg) => stdioSelectionLabel("memory_search", msg),
            (err) => (err instanceof SurfaceCensusError ? err.message : `unexpected ${String(err)}`),
          ),
        );
      }
      const refused = (problem: string) => `surface census unavailable (stdio-unavailable): tools/call reply: ${problem}`;
      expect(outcomes).toEqual([
        refused("error.code is absent, not an integer"),
        refused("error.code is 1.5, not an integer"),
        refused("error.message is absent, not a string"),
        refused("error.message is 7, not a string"),
        refused(`error is ${JSON.stringify(invalid)}, not an object`),
        refused("error is null, not an object"),
        // A well-formed error reply still reaches the refusal classifier.
        "invalid arguments refused",
      ]);
    } finally {
      await session.close().catch(() => undefined);
    }
  }, 10_000);

  test("a reply written before the stdio server exits is received when its exit is reported first", async () => {
    const child = fakeChild();
    const session = new StdioSession(child, { requestTimeoutMs: 2_000, exitTimeoutMs: 1_000 });
    const reply = { jsonrpc: "2.0", id: 1, result: { content: [] } };
    try {
      const answer = session.request("tools/call", { name: "memory_search", arguments: {} }).then(
        (msg) => msg,
        (err) => String(err?.message ?? err),
      );
      // A child's exit can be reported before the stdout data it wrote reaches the reader; close follows both.
      child.emit("exit", 0, null);
      const delivered = new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
      (child.stdout as PassThrough).write(JSON.stringify(reply) + "\n");
      await delivered;
      child.emit("close", 0, null);
      expect(await answer).toEqual(reply);
      expect(session.exitStatus).toEqual({ status: 0, signal: null });
    } finally {
      await session.close().catch(() => undefined);
    }
  }, 10_000);

  test("a stdio server whose stdout stays open after it exits ends the session once the exit budget has passed", async () => {
    const child = fakeChild();
    const session = new StdioSession(child, { requestTimeoutMs: 5_000, exitTimeoutMs: 100 });
    const started = Date.now();
    try {
      const waiting = errorOf(session.request("tools/list", {}));
      child.emit("exit", 3, null);
      const err = await waiting;
      expect(err).toBeInstanceOf(SurfaceCensusError);
      expect(err.code).toBe("stdio-unavailable");
      expect(err.message).toContain("stdio server exited with status 3 before answering tools/list");
      expect(Date.now() - started).toBeLessThan(2_000);
      await session.close();
      expect(session.exitStatus).toEqual({ status: 3, signal: null });
    } finally {
      await session.close().catch(() => undefined);
    }
  }, 10_000);

  test("a reply a real stdio server writes just before it exits is received, in each of 20 runs", async () => {
    const outcomes: string[] = [];
    for (let i = 0; i < 20; i++) {
      const session = new StdioSession(
        stubServer(
          `process.stdin.once("data", (d) => { const id = JSON.parse(String(d).split("\\n")[0]).id; require("node:fs").writeSync(1, JSON.stringify({ jsonrpc: "2.0", id, result: { ok: true } }) + "\\n"); process.exit(0); });`,
        ),
        { requestTimeoutMs: 2_000, exitTimeoutMs: 1_000 },
      );
      try {
        outcomes.push(
          await session.request("initialize", {}).then(
            (msg) => JSON.stringify(msg.result),
            (err) => String(err?.message ?? err),
          ),
        );
      } finally {
        await session.close().catch(() => undefined);
      }
    }
    expect(outcomes).toEqual(Array.from({ length: 20 }, () => '{"ok":true}'));
  }, 60_000);
});

describe("answer body read deadline", () => {
  test("an answer whose stream cancel never settles still ends at the deadline", async () => {
    const res = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n\n'));
        },
        cancel: () => new Promise<void>(() => {}),
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = Date.now();
    const label = await Promise.race([
      readEventStreamAnswer(res, 100),
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve("still reading after 2000 ms"), 2_000);
      }),
    ]);
    clearTimeout(timer);
    expect(label).toBe("HTTP 200 event-stream read deadline 100 ms");
    expect(Date.now() - started).toBeLessThan(2_000);
  }, 10_000);

  test("an SSE body that stays open ends at the deadline with a named outcome", async () => {
    const sockets = new Set<Socket>();
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n\n');
    });
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/a2a`, { headers: { accept: "text/event-stream" } });
      const started = Date.now();
      const label = await readEventStreamAnswer(res, 120);
      expect(label).toBe("HTTP 200 event-stream read deadline 120 ms");
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      for (const socket of [...sockets]) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 10_000);

  test("a body the deadline cancels inside a UTF-8 sequence keeps only the text decoded before it", async () => {
    const res = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([0x5b, 0xe2, 0x82]));
        },
      }),
    );
    expect(await readAnswerBody(res, 100)).toEqual({ status: 200, text: "[", timedOut: true });
  }, 10_000);
});

describe("answer body read failure", () => {
  test("a body read rejected without a reason fails, never as the text read before it", async () => {
    let pulls = 0;
    const res = new Response(
      new ReadableStream({
        pull(controller) {
          if (pulls++ === 0) controller.enqueue(new TextEncoder().encode("[]"));
          else controller.error(undefined);
        },
      }),
    );
    const outcome = await readAnswerBody(res, 2_000).then(
      (body) => `read ${JSON.stringify(body)}`,
      (err) => (err instanceof SurfaceCensusError ? err.message : `unexpected ${String(err)}`),
    );
    expect(outcome).toBe("surface census unavailable (witness-unavailable): the answer body read was rejected without a reason");
  }, 10_000);
});

// ─── Observation-level checks with a stand-in Harper ─────────────────────────

type StallRule = (where: "http" | "ops", path: string, msg: any, headers: IncomingHttpHeaders) => boolean;

/**
 * A stand-in Harper for observeSurface: an HTTP and an operations server on
 * 127.0.0.1 that answer every request the observation makes, and instances
 * that pass the own-instance check. A request `stall` picks gets its answer
 * written but never ended; `soulAnswer`, when given, is the body of every Soul read.
 */
async function standInHarper(scratch: string, stall: StallRule, soulAnswer?: Buffer): Promise<{ lifecycle: SurfaceLifecycle; close: () => Promise<void> }> {
  const sockets = new Set<Socket>();
  const serve = async (where: "http" | "ops", answer: (path: string, msg: any) => { status: number; body: string | Buffer; contentType?: string }) => {
    const server = createServer((req, res) => {
      let text = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => (text += chunk));
      req.on("end", () => {
        let msg: any;
        try {
          msg = JSON.parse(text);
        } catch {
          msg = undefined;
        }
        const path = req.url ?? "/";
        const { status, body, contentType } = answer(path, msg);
        res.writeHead(status, { "content-type": contentType ?? "application/json" });
        if (stall(where, path, msg, req.headers)) res.write(body);
        else res.end(body);
      });
    });
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    return { server, url: `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}` };
  };
  const reply = (msg: any, result: unknown) => ({ status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: msg?.id ?? null, result }) });
  const refused = { status: 403, error: "soul_write_requires_operator" };
  const http = await serve("http", (path, msg) => {
    if (path.startsWith("/oauth")) return { status: 404, body: JSON.stringify({ error: "not found" }) };
    if (path === "/a2a") {
      return { status: 200, contentType: "text/event-stream", body: `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg?.id ?? null, result: {} })}\n\n` };
    }
    if (msg?.id === undefined) return { status: 202, body: "" };
    if (msg.method === "tools/list") return reply(msg, { tools: [{ name: "memory_search" }] });
    if (msg.method === "tools/call" && msg.params?.name === "soul_set") {
      return reply(msg, { isError: true, content: [{ type: "text", text: JSON.stringify(refused) }], structuredContent: refused });
    }
    return reply(msg, {});
  });
  const ops = await serve("ops", (_path, msg) => {
    if (msg?.operation === "get_configuration") return { status: 200, body: JSON.stringify({ authentication: PRODUCTION_AUTHENTICATION }) };
    if (msg?.operation === "search_by_value") return { status: 200, body: soulAnswer ?? "[]" };
    return { status: 200, body: JSON.stringify({ message: "inserted 1 of 1 records" }) };
  });
  const instance = (): HarperInstance => ({
    httpURL: http.url,
    opsURL: ops.url,
    installDir: mkdtempSync(join(scratch, "harper-")),
    // The own-instance check reads only pid, exitCode and signalCode; nothing signals this process.
    process: { pid: process.pid, exitCode: null, signalCode: null } as unknown as ChildProcess,
    admin: { username: "admin", password: "x" },
    external: false,
    ownsInstallDir: true,
  });
  const census = async () => ({ instance: instance(), snapshot: { nativeTools: { tools: { memory_search: { defName: "memory_search", impl: true } } } } });
  return {
    lifecycle: {
      observeCensus: census as unknown as SurfaceLifecycle["observeCensus"],
      startHarper: async () => instance(),
      stopHarper: async () => undefined,
    },
    close: async () => {
      for (const socket of [...sockets]) socket.destroy();
      await Promise.all([http.server, ops.server].map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
    },
  };
}

interface StubStdio {
  /** Delay before answering initialize, in ms. */
  initializeDelayMs?: number;
  /** Answer initialize without jsonrpc. */
  badInitialize?: boolean;
  /** Delay between SIGTERM and exit, in ms. */
  exitDelayMs?: number;
  /** Stay running after SIGTERM. */
  ignoreSigterm?: boolean;
}

/** A stand-in stdio package: descriptors for one tool, and a server (run with node) that writes its pid to $HOME/stdio-stub.pid and the time it receives SIGTERM to $HOME/stdio-stub.sigterm. */
function writeStubStdioPackage(dir: string, o: StubStdio): void {
  mkdirSync(join(dir, "dist", "tool-descriptors"), { recursive: true });
  writeFileSync(
    join(dir, "dist", "tool-descriptors", "index.js"),
    [
      'export const STDIO_TOOL_DESCRIPTORS = [{ name: "memory_search" }];',
      "export const SURFACE_EXEMPTIONS = { registryOnly: [], adapterOnly: [] };",
      'export function toStdioMcpToolDef() { return { inputSchema: { properties: { query: { type: "string" } } } }; }',
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "dist", "index.js"),
    `const o = ${JSON.stringify(o)};
const fs = process.getBuiltinModule("node:fs");
fs.writeFileSync(process.env.HOME + "/stdio-stub.pid", String(process.pid));
process.on("SIGTERM", () => {
  fs.writeFileSync(process.env.HOME + "/stdio-stub.sigterm", String(Date.now()));
  if (!o.ignoreSigterm) setTimeout(() => process.exit(0), o.exitDelayMs ?? 0);
});
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (let nl = buf.indexOf("\\n"); nl >= 0; nl = buf.indexOf("\\n")) {
    const msg = JSON.parse(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    if (msg.id === undefined) continue;
    if (msg.method === "initialize" && o.badInitialize) send({ id: msg.id, result: {} });
    else if (msg.method === "initialize") setTimeout(() => send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "stub", version: "1" } } }), o.initializeDelayMs ?? 0);
    else if (msg.method === "tools/list") send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "memory_search" }] } });
    else send({ jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text", text: "refused" }] } });
  }
});
`,
  );
}

interface StandInOutcome {
  observation?: SurfaceObservation;
  error?: any;
  /** Whether the stub stdio server was running when observeSurface settled; undefined when it never started. */
  stdioRunning?: boolean;
  /** When observeSurface was called and when it settled (Date.now()). */
  startedAt?: number;
  settledAt?: number;
  /** When the stub stdio server received SIGTERM (Date.now() in the stub); undefined when it did not. */
  sigtermAt?: number;
}

/** Run observeSurface against the stand-ins, then stop the stub stdio server if it still runs and remove the scratch tree. */
async function observeWithStandIns(o: {
  stdio?: StubStdio;
  stall?: StallRule;
  stdioRequestTimeoutMs?: number;
  stdioExitTimeoutMs?: number;
  readDeadlineMs?: number;
  /** The stub stdio server's `kill` fails, the way Node reports one it cannot deliver. */
  failKill?: boolean;
  /** The body of every Soul read. */
  soulAnswer?: Buffer;
}): Promise<StandInOutcome> {
  const scratch = mkdtempSync(join(tmpdir(), "flair-census-observe-"));
  let harper: Awaited<ReturnType<typeof standInHarper>> | undefined;
  let pid: number | undefined;
  try {
    harper = await standInHarper(scratch, o.stall ?? (() => false), o.soulAnswer);
    const root = join(scratch, "root");
    const sources: Array<[string, string]> = [
      ["dist/resources/mcp-handler.js", NATIVE],
      ["dist/resources/A2AAdapter.js", A2A],
      ["node_modules/@harperfast/oauth/dist/lib/mcp/index.js", OAUTH],
      ["node_modules/@harperfast/oauth/package.json", JSON.stringify({ version: "0.0.0" })],
    ];
    for (const [rel, text] of sources) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    }
    writeStubStdioPackage(join(scratch, "stdio"), o.stdio ?? {});
    const outcome: StandInOutcome = {};
    // The failure is injected on the stdio child the observation spawns: an "error" event, and the child keeps running.
    const spawnStdio: SurfaceLifecycle["spawnStdio"] = o.failKill
      ? (command, args, options) => {
          const child = spawn(command, args, options);
          child.kill = () => {
            child.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM", syscall: "kill" }));
            return false;
          };
          return child;
        }
      : undefined;
    outcome.startedAt = Date.now();
    try {
      outcome.observation = await observeSurface({
        root,
        stdioPackageDir: join(scratch, "stdio"),
        bases: {},
        scratch,
        stdioRequestTimeoutMs: o.stdioRequestTimeoutMs,
        stdioExitTimeoutMs: o.stdioExitTimeoutMs ?? 3_000,
        readDeadlineMs: o.readDeadlineMs,
        lifecycle: { ...harper.lifecycle, spawnStdio },
      });
    } catch (err) {
      outcome.error = err;
    } finally {
      outcome.settledAt = Date.now();
    }
    try {
      pid = Number(readFileSync(join(scratch, "stdio-stub.pid"), "utf8"));
    } catch {
      pid = undefined;
    }
    if (pid !== undefined) outcome.stdioRunning = isAlive(pid);
    try {
      outcome.sigtermAt = Number(readFileSync(join(scratch, "stdio-stub.sigterm"), "utf8"));
    } catch {
      outcome.sigtermAt = undefined;
    }
    return outcome;
  } finally {
    if (pid !== undefined && isAlive(pid)) process.kill(pid, "SIGKILL");
    await harper?.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * An observation whose answer reads use a non-default deadline finishes well inside
 * one default deadline (ANSWER_READ_DEADLINE_MS, 10_000 ms): a read that ignored the
 * observation's deadline would wait the default out even when its label names the
 * observation's own.
 */
const OPEN_BODY_OBSERVATION_BOUND_MS = 8_000;

function expectInsideOneDefaultDeadline(o: StandInOutcome): void {
  expect(o.settledAt! - o.startedAt!).toBeLessThan(OPEN_BODY_OBSERVATION_BOUND_MS);
}

/** The comparison's differences once `edit` changes a manifest-matching observation. */
function diffsWith(edit: (o: SurfaceObservation) => void): string[] {
  const o = observationFrom(manifest());
  edit(o);
  return compareSurface(o, manifest());
}

describe("observation budget, teardown and read deadlines (stand-in Harper)", () => {
  test("each observation's stdio request budget is its own", async () => {
    const short = await observeWithStandIns({ stdio: { initializeDelayMs: 600 }, stdioRequestTimeoutMs: 100 });
    expect(short.observation).toBeUndefined();
    expect(short.error).toBeInstanceOf(SurfaceCensusError);
    expect(short.error.code).toBe("stdio-unavailable");
    expect(short.error.message).toContain("initialize got no answer in 100 ms");
    const long = await observeWithStandIns({ stdio: { initializeDelayMs: 600 }, stdioRequestTimeoutMs: 5_000 });
    expect(long.error).toBeUndefined();
    expect(long.observation?.stdio.listed).toEqual(["memory_search"]);
  }, 20_000);

  test("a successful observation returns only after its stdio server has exited", async () => {
    const { observation, error, stdioRunning } = await observeWithStandIns({ stdio: { exitDelayMs: 1_000 } });
    expect(error).toBeUndefined();
    expect(observation).toBeDefined();
    expect(stdioRunning).toBe(false);
  }, 20_000);

  test("a failed observation awaits the stdio session's close before it rethrows", async () => {
    const { error, stdioRunning } = await observeWithStandIns({ stdio: { badInitialize: true, exitDelayMs: 1_000 } });
    expect(error).toBeInstanceOf(SurfaceCensusError);
    expect(error.code).toBe("stdio-unavailable");
    expect(error.message).toContain("initialize reply: jsonrpc is absent");
    expect(stdioRunning).toBe(false);
  }, 20_000);

  test("a native answer body that stays open fails the observation at its read deadline, never as an answer or a refusal", async () => {
    const mcp = (method: string, tool?: string): StallRule => (where, path, msg) =>
      where === "http" && path === "/mcp" && msg?.method === method && (tool === undefined || msg.params?.name === tool);
    const cases: Array<[string, StallRule]> = [
      ["tools/list", mcp("tools/list")],
      ["tools/call", mcp("tools/call", "soul_set")],
    ];
    for (const [method, stall] of cases) {
      const outcome = await observeWithStandIns({ stall, readDeadlineMs: 300 });
      const { observation, error } = outcome;
      expectInsideOneDefaultDeadline(outcome);
      expect(observation).toBeUndefined();
      expect(error).toBeInstanceOf(SurfaceCensusError);
      expect(error.code).toBe("witness-unavailable");
      expect(error.message).toContain(`${method} answer body ended at the 300 ms read deadline`);
    }
  }, 20_000);

  test("each observation's read deadline bounds its operations API answers", async () => {
    const insert = await observeWithStandIns({ readDeadlineMs: 300, stall: (where, _path, msg) => where === "ops" && msg?.operation === "insert" });
    expectInsideOneDefaultDeadline(insert);
    expect(insert.error).toBeInstanceOf(SurfaceCensusError);
    expect(insert.error.code).toBe("witness-unavailable");
    expect(insert.error.message).toContain("insert on harper_oauth_mcp_keys answer body ended at the 300 ms read deadline");
    const soul = await observeWithStandIns({ readDeadlineMs: 500, stall: (where, _path, msg) => where === "ops" && msg?.operation === "search_by_value" });
    expectInsideOneDefaultDeadline(soul);
    expect(soul.error).toBeInstanceOf(SurfaceCensusError);
    expect(soul.error.code).toBe("witness-unavailable");
    expect(soul.error.message).toContain("search_by_value on Soul answer body ended at the 500 ms read deadline");
  }, 30_000);

  test("an A2A event stream that stays open is recorded at the observation's read deadline, and the comparison rejects it", async () => {
    const label = "HTTP 200 event-stream read deadline 300 ms";
    const outcome = await observeWithStandIns({
      readDeadlineMs: 300,
      stall: (where, path, msg) => where === "http" && path === "/a2a" && msg?.method === "tasks/get",
    });
    const { observation, error } = outcome;
    expect(error).toBeUndefined();
    expectInsideOneDefaultDeadline(outcome);
    expect(observation!.a2a.witness["tasks/get"]).toBe(label);
    const diffs = diffsWith((o) => {
      o.a2a.witness["tasks/get"] = label;
    });
    expect(diffs).toHaveLength(1);
    expect(diffs[0]).toStartWith("A2A method tasks/get: expected");
    expect(diffs[0]).toContain(label);
  }, 60_000);

  test("an OAuth answer that stays open is recorded at the observation's read deadline in each state, and the comparison rejects it", async () => {
    const label = "HTTP 404 read deadline 300 ms";
    const outcome = await observeWithStandIns({ readDeadlineMs: 300, stall: (where, path) => where === "http" && path === "/oauth/mcp/register" });
    const { observation, error } = outcome;
    expect(error).toBeUndefined();
    expectInsideOneDefaultDeadline(outcome);
    expect(observation!.oauth.witness["POST register"]).toEqual({ "enabled-state": label, "flag-off-state": label, "no-provider-state": label });
    const diffs = diffsWith((o) => {
      for (const state of SURFACE_FORMS["oauth-action"]) o.oauth.witness["POST register"][state] = label;
    });
    expect(diffs).toHaveLength(3);
    for (const state of SURFACE_FORMS["oauth-action"]) {
      expect(diffs.some((d) => d.startsWith(`OAuth action POST register in the ${state}`) && d.includes(label))).toBe(true);
    }
  }, 60_000);

  test("a disabled-state MCP answer that stays open is recorded at the observation's read deadline, and the comparison rejects it", async () => {
    const label = "HTTP 200 read deadline 300 ms";
    const outcome = await observeWithStandIns({
      readDeadlineMs: 300,
      stall: (where, path, _msg, headers) => where === "http" && path === "/mcp" && headers.authorization === undefined,
    });
    const { observation, error } = outcome;
    expect(error).toBeUndefined();
    expectInsideOneDefaultDeadline(outcome);
    expect(observation!.native.methodWitness["(endpoint, disabled state)"]).toBe(label);
    const diffs = diffsWith((o) => {
      o.native.methodWitness["(endpoint, disabled state)"] = label;
    });
    expect(diffs).toHaveLength(1);
    expect(diffs[0]).toStartWith("native JSON-RPC method (endpoint, disabled state): expected");
    expect(diffs[0]).toContain(label);
  }, 60_000);

  test("an observation's stdio exit budget is its own: SIGKILL follows SIGTERM after it", async () => {
    const { observation, error, stdioRunning, settledAt, sigtermAt } = await observeWithStandIns({ stdio: { ignoreSigterm: true }, stdioExitTimeoutMs: 300 });
    expect(error).toBeUndefined();
    expect(observation).toBeDefined();
    expect(stdioRunning).toBe(false);
    expect(sigtermAt).toBeDefined();
    // SIGKILL waits for the 300 ms budget, well under the 5_000 ms default.
    expect(settledAt! - sigtermAt!).toBeGreaterThanOrEqual(250);
    expect(settledAt! - sigtermAt!).toBeLessThan(2_500);
  }, 20_000);

  test("a failed observation whose stdio close also fails throws both errors", async () => {
    const { error, stdioRunning } = await observeWithStandIns({ stdio: { badInitialize: true }, failKill: true, stdioExitTimeoutMs: 200 });
    expect(stdioRunning).toBe(true);
    expect(error).toBeInstanceOf(AggregateError);
    expect(error.errors).toHaveLength(2);
    expect(error.errors[0].message).toContain("initialize reply: jsonrpc is absent");
    expect(error.errors[1].message).toContain("did not exit after SIGKILL within 200 ms");
    expect(error.message).toContain("initialize reply: jsonrpc is absent");
    expect(error.message).toContain("the stdio session's close also failed");
    expect(error.message).toContain("did not exit after SIGKILL within 200 ms");
  }, 20_000);

  test("a close that fails after a successful observation is thrown as itself", async () => {
    const { observation, error, stdioRunning } = await observeWithStandIns({ failKill: true, stdioExitTimeoutMs: 200 });
    expect(observation).toBeUndefined();
    expect(stdioRunning).toBe(true);
    expect(error).not.toBeInstanceOf(AggregateError);
    expect(error).toBeInstanceOf(SurfaceCensusError);
    expect(error.code).toBe("stdio-unavailable");
    expect(error.message).toContain("did not exit after SIGKILL within 200 ms");
  }, 20_000);

  test("a Soul read whose body ends inside a UTF-8 sequence fails the observation, never as an empty Soul snapshot", async () => {
    const { observation, error } = await observeWithStandIns({ soulAnswer: Buffer.from([0x5b, 0x5d, 0xe2, 0x82]) });
    expect(observation).toBeUndefined();
    expect(error).toBeInstanceOf(SurfaceCensusError);
    expect(error.code).toBe("witness-unavailable");
    expect(error.message).toContain("search_by_value answered a body that is not JSON");
  }, 20_000);
});
