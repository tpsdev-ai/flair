// Unit checks for the protocol surface census helpers
// (test/helpers/surface-census.ts). The real-Harper and stdio comparison lives
// in test/integration/surface-census.test.ts.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  A2A_DISPATCH_SHAPES,
  NATIVE_DISPATCH_SHAPES,
  STDIO_LIST_PAGES,
  SURFACE_FORMS,
  SurfaceCensusError,
  a2aDispatchMethods,
  compareSurface,
  coverageContractDiffs,
  eventStreamLabel,
  listStdioTools,
  nativeDispatchMethods,
  oauthDispatchActions,
  refusalCases,
  rpcLabel,
  selectionLabel,
  stdioSelectionLabel,
  type SurfaceManifest,
  type SurfaceObservation,
} from "../helpers/surface-census";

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

describe("dispatch readers", () => {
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
    switch (rpcMethod) {
        case "initialize":
            return rpcResult(id, {});
        case "ping":
            return rpcResult(id, {});
        default:
            return rpcError(id, -32601, \`method not found: \${rpcMethod}\`);
    }
}`;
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
