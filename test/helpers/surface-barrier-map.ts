/**
 * The census-to-branch map of the surface-principal barrier (flair#2084).
 *
 * Every identity the two census manifests record (registered resources, the
 * per-state resources and mounts of test/fixtures/registration-census-manifest.json,
 * and the protocol entries of test/fixtures/surface-census-manifest.json) maps
 * to the enforcing branches that decide a principal's admission on it, or to
 * one named exclusion the barrier does not claim. An identity the map does not
 * place is reported, never defaulted (test/unit/surface-barrier-map.test.ts).
 *
 * Each branch names its source anchors (text that must occur in that file the
 * stated number of times) and the tests that exercise it, by name. A branch
 * with no test names the missing test instead.
 */

export const UNIT = "test/unit-isolated/principal-policy.test.ts";
export const REAL = "test/integration/surface-barrier.test.ts";
export const MAP_UNIT = "test/unit/surface-barrier-map.test.ts";
export const REGISTRATION_CENSUS = "test/integration/registration-census.test.ts";
export const ADMIN_HANDLERS = "test/unit-isolated/admin-classification-failed-read-2084.test.ts";

export interface Anchor { file: string; text: string; count?: number }
export interface TestRef { file: string; name: string }
export interface Branch {
  /** The claim entry (E1-E8, or the step-4 pins). */
  claim: string;
  /** The refusal line's layer, when the branch logs one. */
  layers: string[];
  anchors: Anchor[];
  tests: TestRef[];
  /** A test the branch still needs, named. */
  missing?: string;
}

const AM = "resources/auth-middleware.ts";
const AA = "resources/agent-auth.ts";
const PP = "resources/principal-policy.ts";
const MCP = "resources/mcp-handler.ts";
const u = (name: string): TestRef => ({ file: UNIT, name });
const r = (name: string): TestRef => ({ file: REAL, name });

export const BRANCHES: Record<string, Branch> = {
  "policy-core": {
    claim: "E1",
    layers: [],
    anchors: [
      { file: PP, text: "export function classifyPrincipalRecord(" },
      { file: PP, text: "export async function requirePrincipalPolicy(" },
      { file: PP, text: "export function principalPolicyLogLine(" },
    ],
    tests: [u("the dormant-surface literals are the fixed refusal"), u("policy:legacy-record"), u("policy:lookup-failed"), u("policy:missing-principal"), u("policy:malformed-authority")],
  },
  "gate-ed25519": {
    claim: "E2",
    layers: ["ed25519"],
    anchors: [{ file: AM, text: 'principalPolicyRefusalFor(request, agentId, "ed25519", "deny", { value: agent })' }],
    tests: [u("boundary:ed25519"), r("barrier:rest:ed25519"), r("barrier:rest:a2a-ed25519")],
  },
  "gate-basic-super-user": {
    claim: "E2",
    layers: ["basic-super-user"],
    anchors: [{ file: AM, text: 'principalPolicyRefusalFor(request, username, "basic-super-user", "allow", { value: read.agent })' }],
    tests: [u("dormancy:entry:basic-super-user")],
  },
  "gate-basic-admin": {
    claim: "E2",
    layers: ["basic-admin"],
    anchors: [{ file: AM, text: 'principalPolicyRefusalFor(request, "admin", "basic-admin", "allow", { value: read.agent })' }],
    tests: [u("boundary:basic-admin"), u("boundary:basic-admin-websocket"), r("barrier:rest:basic-admin")],
  },
  "gate-basic-harper-user": {
    claim: "E2",
    layers: ["basic-harper-user"],
    anchors: [{ file: AM, text: 'principalPolicyRefusalFor(request, user, "basic-harper-user", "allow", { value: read.agent })' }],
    tests: [u("boundary:basic-harper-user"), u("boundary:basic-harper-user-websocket"), r("barrier:rest:basic-harper-user")],
  },
  "gate-basic-pair-bootstrap": {
    claim: "E2",
    layers: ["basic-pair-bootstrap"],
    anchors: [{ file: AM, text: 'principalPolicyRefusalFor(request, user, "basic-pair-bootstrap", "allow", { value: read.agent })' }],
    tests: [u("boundary:basic-pair-bootstrap"), u("boundary:basic-pair-bootstrap-websocket"), r("barrier:rest:basic-pair-bootstrap")],
  },
  "public-operation": {
    claim: "E2/E3",
    layers: ["public-operation"],
    anchors: [
      { file: AM, text: "const refused = await refusedOnPublicOperation(principal);" },
      { file: AM, text: "if (refused instanceof Response) return refused;" },
      { file: AM, text: "if (refused) anonymizeRequest(request);" },
      { file: AM, text: 'return principalPolicyResponse(refusePrincipal(principal, "public-operation", "lookup-failed", error));' },
      { file: AM, text: "function anonymizeRequest(request: any): void {" },
    ],
    tests: [
      u("boundary:post-auth-public-operation"), u("boundary:public-operation-signed-get-is-anonymous"), u("fault:public-operation answers the retryable refusal and dispatches no handler"),
      r("barrier:public:ed25519-anonymized"), r("barrier:public:harper-token-anonymized"), r("fault:rest:public-operation answers the retryable refusal and dispatches no handler"),
    ],
  },
  "post-auth": {
    claim: "E3",
    layers: ["harper-token", "harper-session", "harper-user"],
    anchors: [
      { file: AM, text: '{ after: "authentication", runFirst: true, name: FLAIR_PRINCIPAL_POLICY_HTTP_NAME }' },
      { file: AM, text: 'const layer = BASIC_AUTH_HEADER_RE.test(header) ? "harper-user" : header ? "harper-token" : "harper-session";' },
    ],
    tests: [
      u("boundary:post-auth-harper-token"), u("boundary:post-auth-harper-session"), u("boundary:post-auth-harper-user"), u("fault:post-auth-harper-token / harper-session / harper-user (REST)"),
      r("barrier:rest:post-auth-harper-token"), r("barrier:rest:post-auth-harper-session"), r("barrier:rest:post-auth-harper-user"),
      r("fault:rest:post-auth-harper-token"), r("fault:rest:post-auth-harper-session"),
    ],
  },
  "ws-upgrade": {
    claim: "E4",
    layers: [],
    anchors: [{ file: AM, text: "if (request?.isWebSocket === true) throw decision.refusal;" }],
    tests: [
      u("boundary:websocket-upgrade-rejects-chain"), u("fault:post-auth on a WebSocket upgrade rejects the chain with the retryable refusal"),
      r("barrier:ws:ed25519"), r("barrier:ws:post-auth-harper-token"), r("barrier:ws:post-auth-harper-session"),
      r("fault:ws:post-auth-harper-token closes with the retryable refusal, not the dormant close"),
    ],
  },
  "resolver-annotated": {
    claim: "E5/E6",
    layers: ["annotated"],
    anchors: [{ file: AA, text: 'const policy = await requirePrincipalPolicy(agentId, readAgentRow, { missing: "allow", layer: "annotated" });' }],
    tests: [
      u("boundary:in-process-agent"), u("boundary:in-process-admin"), u("policy:in-process-unregistered"), u("policy:in-process-lookup-failed"),
      u("fault:resolver-annotated, resolver-harper-user (in-process and stream actions)"),
      r("barrier:ws:session-recheck"), r("barrier:mqtt:table-subscribe-recheck"), r("fault:rest:resolver-annotated (a read and a guarded write)"),
    ],
  },
  "resolver-harper-user": {
    claim: "E5",
    layers: ["harper-user"],
    anchors: [
      { file: AA, text: 'const policy = await requirePrincipalPolicy(username, readAgentRow, { missing: "allow", layer: "harper-user" });' },
      { file: AA, text: 'const policy = await requirePrincipalPolicy(agentId, readAgentRow, { missing: "allow", record: read.agent, layer: "harper-user" });', count: 2 },
    ],
    tests: [u("boundary:anonymous-harper-user"), u("fault:resolver-annotated, resolver-harper-user (in-process and stream actions)")],
  },
  "resolver-ed25519-fallback": {
    claim: "E5",
    layers: ["ed25519-fallback"],
    anchors: [{ file: AA, text: 'layer: "ed25519-fallback"' }],
    tests: [u("dormancy:entry:ed25519-fallback")],
  },
  "presence": {
    claim: "E6",
    layers: ["presence-annotated", "presence-fallback"],
    anchors: [
      { file: "resources/Presence.ts", text: 'layer: "presence-annotated"' },
      { file: "resources/Presence.ts", text: 'layer: "presence-fallback"' },
    ],
    tests: [u("boundary:presence-annotated"), u("dormancy:entry:presence-fallback"), u("fault:presence-annotated answers 503 with Retry-After"), r("fault:rest:presence-annotated")],
  },
  "mcp-pre-dispatch": {
    claim: "E7",
    layers: ["native-pre-dispatch"],
    anchors: [
      { file: MCP, text: 'if (rpcMethod !== "tools/call" && (id !== undefined || rpcMethod === "initialize" || rpcMethod === "ping"))' },
      { file: MCP, text: 'layer: "native-pre-dispatch"' },
      { file: MCP, text: "function preDispatchUnavailable(" },
    ],
    tests: [r("barrier:mcp:pre-dispatch"), r("barrier:mcp:no-id-initialize"), r("barrier:mcp:no-id-ping"), r("fault:mcp:pre-dispatch answers 503 with Retry-After")],
  },
  "mcp-tools-call": {
    claim: "E7",
    layers: ["native-pre-dispatch"],
    anchors: [{ file: MCP, text: "const policyRefusal = await preDispatchRefusal(request, id);" }],
    tests: [r("barrier:mcp:tools-call")],
  },
  "mcp-mapped": {
    claim: "E7",
    layers: ["native-mapped"],
    anchors: [{ file: MCP, text: 'layer: "native-mapped"' }],
    tests: [],
    missing: "unit: requireActivePrincipal refuses a surface mapped principal at native-mapped (on the wire, a request the pre-dispatch check runs on reads the same record there first, so this branch is masked for it)",
  },
  "mcp-notification": {
    claim: "E7 (availability)",
    layers: [],
    anchors: [{ file: MCP, text: 'if (rpcMethod !== "tools/call" && (id !== undefined || rpcMethod === "initialize" || rpcMethod === "ping"))' }],
    tests: [r("availability:mcp-notification-gets-no-unsolicited-error")],
  },
  "subscribe-admission": {
    claim: "E8",
    layers: ["resource-subscribe"],
    anchors: [
      { file: "resources/subscribe-admission-policy.ts", text: "export async function subscribeAdmissionRefusal(" },
      { file: "resources/subscribe-admission-policy.ts", text: "export function admitSubscribe(" },
      { file: "resources/subscribe-admission-policy.ts", text: "export function presentsCredential(" },
      { file: "resources/subscribe-admission.ts", text: "export function admitResourceSubscriptions(" },
    ],
    tests: [
      u("decides the gate's verified annotation, then the session's Harper user, on the named layer"),
      u("a request presentsCredential accepts that resolves to no principal is refused, never anonymous"),
      u("availability: a credential flair does not verify and Harper did not resolve is left to Harper's checks"),
      u("admitSubscribe replaces the static once, refuses before delegating, and keeps receiver and arguments"),
      u("fault:subscribe-admission refuses with the retryable refusal"),
      r("barrier:mqtt:resource-subscribe-admission"), r("fault:mqtt:resource-subscribe-admission answers the generic failure, not not-authorized"),
    ],
  },
  "oauth-subscribe-admission": {
    claim: "E8",
    layers: ["resource-subscribe"],
    anchors: [{ file: "resources/oauth-subscribe-admission.ts", text: "admitResourceSubscriptions(component.OAuthResource);" }],
    tests: [{ file: REGISTRATION_CENSUS, name: "resource registrations match the expected manifest" }, u("admitSubscribe replaces the static once, refuses before delegating, and keeps receiver and arguments")],
    missing: "real Harper: an MQTT SUBSCRIBE to the OAuth component's resource by a surface principal is refused at resource-subscribe (the census proves only that the replacement is installed)",
  },
  "table-subscription": {
    claim: "E8",
    layers: [],
    anchors: [{ file: "resources/table-subscription-policy.ts", text: "return isPrincipalPolicyRefusal(err);" }],
    tests: [r("barrier:mqtt:table-subscribe-recheck")],
  },
  "admin-classification": {
    claim: "E8",
    layers: ["admin-classification"],
    anchors: [
      { file: "resources/agent-admin.ts", text: "if (isSurfaceRecord(row)) return false;" },
      { file: "resources/agent-admin.ts", text: "if (isSurfaceRecord(record)) return false;" },
      { file: AA, text: "export async function isAdmin(agentId: string): Promise<boolean> {" },
      { file: AA, text: 'throw refusePrincipal(agentId, ADMIN_CLASSIFICATION_LAYER, "lookup-failed", error);' },
      { file: PP, text: "export async function policyDecisionOrAnswer<T>(" },
      // Every handler that consults annotatedCallerIsAdmin answers its refusal through policyDecisionOrAnswer.
      ...["Memory", "MemoryReindex", "MemoryReflect", "MemoryConsolidate", "AutoPromoteCandidates", "MemoryMaintenance"].map((name) => ({
        file: `resources/${name}.ts`, text: "policyDecisionOrAnswer(annotatedCallerIsAdmin(request))",
      })),
    ],
    tests: [
      u("policy:surface-never-admin"), u("fault:admin-classification — a failed read is the retryable refusal, configured ids included"),
      r("fault:rest:admin-classification answers the retryable refusal, not the ordinary 403"),
      r("fault:rest:admin-classification is never treated as admin: no reindex report of another agent's memories"),
      ...["Memory _reindex of another agent's row", "ReflectMemories naming another agent", "AutoPromoteCandidates naming another agent", "ConsolidateMemories naming another agent", "MemoryMaintenance naming another agent"]
        .map((name) => ({ file: ADMIN_HANDLERS, name: `admin-read-failure:${name}` })),
    ],
  },
  "write-boundaries": {
    claim: "E5 (boundaries)",
    layers: [],
    anchors: [
      { file: "resources/owner-scoped-write-policy.ts", text: "if (isPrincipalPolicyRefusal(err)) throw err;" },
      { file: "resources/table-patch-policy.ts", text: "if (isPrincipalPolicyRefusal(err)) throw err;" },
      { file: "resources/table-post-policy.ts", text: "if (isPrincipalPolicyRefusal(err)) throw err;" },
    ],
    tests: [u("boundary:write-policies-keep-the-policy-refusal"), r("fault:rest:resolver-annotated (a read and a guarded write)")],
  },
  "availability-http": {
    claim: "availability",
    layers: [],
    anchors: [
      { file: AM, text: "return answerPolicyUnavailable(request, await nextLayer(request));" },
      { file: PP, text: "export function noteRetryAfter(" },
      { file: PP, text: "export function answerPolicyUnavailable<T>(" },
    ],
    tests: [
      u("availability:rest-answer is 503 with Retry-After, the stable remedy, and distinct from the dormant 403"),
      u("availability:absent-record-is-legacy-success"),
      u("availability:no-failure-caching — the next call reads again and is admitted"),
      u("availability:thrown refusal carries Retry-After onto the request's response headers"),
      u("availability:allow-hook-denial — a failed read inside a resource hook is answered as the retryable refusal"),
      r("fault:rest:resolver-annotated (a read and a guarded write)"),
    ],
  },
  "admin-challenge": {
    claim: "pin (step 4)",
    layers: [],
    anchors: [
      { file: AM, text: "if (request._flairAdminChallenge === true) return adminPageChallenge();" },
      { file: AM, text: "return answered?.status === 401 ? adminPageChallenge() : answered;" },
    ],
    tests: [r("pin:admin-cookie-without-authorization-is-challenged")],
  },
  "public-handlers-no-identity": {
    claim: "pin (step 4)",
    layers: [],
    anchors: [{ file: AM, text: "function isPublicOperation(request: any, method: string, decisionPath: string): boolean {" }],
    tests: [{ file: MAP_UNIT, name: "pin:public-handlers-read-no-identity" }],
  },
};

/** What the barrier does not claim, by name: an identity mapped here is outside A0. */
export const EXCLUSIONS: Record<string, string> = {
  "oauth-issuance": "OAuth issuance is a non-claim: the authorization flow that issues tokens is not covered",
  "public-document-mount": "a mount that serves a public document and reads no principal (the principal-policy middleware is not on it)",
  "mcp-off": "the native MCP endpoint is not mounted in this state",
};

const HTTP = ["gate-ed25519", "gate-basic-super-user", "gate-basic-admin", "gate-basic-harper-user", "post-auth", "public-operation"];
const STREAM = ["ws-upgrade", "resolver-annotated", "resolver-harper-user"];
const RESOURCE = [...HTTP, ...STREAM, "resolver-ed25519-fallback", "availability-http"];
const MCP_CALL = ["mcp-tools-call", "mcp-mapped"];

/**
 * Registered resource classes with no subscribe replacement of their own: each
 * is an empty subclass (the anchor) whose static subscribe is its parent's
 * admitted one.
 */
export const INHERITS_SUBSCRIBE: Record<string, { parent: string; anchor: Anchor }> = {
  a2a: { parent: "A2AAdapter", anchor: { file: "resources/A2AAdapter.ts", text: "export class a2a extends A2AAdapter {}" } },
};

export type Identity =
  | { kind: "registration"; name: string; category: string; staticLine: string }
  | { kind: "state-resource"; state: string; name: string; category: string; staticLine: string }
  | { kind: "mount"; state: string; type: string; urlPath: string | null; order: string[] }
  | { kind: "surface"; id: string; surface: string };

export function identityName(i: Identity): string {
  switch (i.kind) {
    case "registration": return `registration:${i.name}`;
    case "state-resource": return `state:${i.state}:resource:${i.name}`;
    case "mount": return `state:${i.state}:mount:${i.type}:${i.urlPath ?? "(any path)"}`;
    case "surface": return `surface:${i.id}`;
  }
}

/** Every identity both manifests record. */
export function censusIdentities(registration: any, surface: any): Identity[] {
  const out: Identity[] = [];
  for (const [name, v] of Object.entries<any>(registration.resources ?? {})) {
    out.push({ kind: "registration", name, category: String(v.category), staticLine: String(v.static?.[0] ?? "") });
  }
  for (const [state, s] of Object.entries<any>(registration.states ?? {})) {
    for (const [name, v] of Object.entries<any>(s.resources ?? {})) {
      out.push({ kind: "state-resource", state, name, category: String(v.category), staticLine: String(v.static?.[0] ?? "") });
    }
    for (const [type, mounts] of Object.entries<any>(s.mounts ?? {})) {
      for (const m of mounts as any[]) out.push({ kind: "mount", state, type, urlPath: m.urlPath ?? null, order: [...(m.order ?? [])] });
    }
  }
  for (const [id, v] of Object.entries<any>(surface.entries ?? {})) out.push({ kind: "surface", id, surface: String(v.surface) });
  return out;
}

const hasSubscribe = (staticLine: string) => /(?:^|\s)subscribe=assigned(?:\s|$)/.test(staticLine);

/** True iff `order` runs the gate, then Harper's authentication, then the policy check, then the resources. */
export function httpOrderHoldsTheBarrier(order: readonly string[]): boolean {
  const at = (n: string) => order.indexOf(n);
  const g = at("flair-auth-middleware"), a = at("authentication"), p = at("flair-principal-policy"), rest = at("rest");
  return g >= 0 && a > g && p > a && rest > p;
}

/**
 * The branches (or one exclusion, as `excluded:<name>`) of one identity, or a
 * string starting `UNMAPPED:` that says why the identity has no place.
 */
export function branchesFor(i: Identity): string[] | string {
  switch (i.kind) {
    case "registration":
      if (i.category === "resource") {
        const pair = i.name === "FederationPair" ? ["gate-basic-pair-bootstrap"] : [];
        if (hasSubscribe(i.staticLine)) return [...RESOURCE, "subscribe-admission", ...pair];
        if (INHERITS_SUBSCRIBE[i.name]) return [...RESOURCE, "subscribe-admission", ...pair];
        return `UNMAPPED: resource class ${i.name} has no subscribe replacement and no recorded parent`;
      }
      if (i.category === "table") {
        if (hasSubscribe(i.staticLine)) return `UNMAPPED: table ${i.name} carries a resource subscribe replacement`;
        return [...RESOURCE, "table-subscription", "write-boundaries", ...(i.name === "Presence" ? ["presence"] : [])];
      }
      if (i.category === "non-class") return [...HTTP];
      return `UNMAPPED: unknown category ${i.category} for ${i.name}`;
    case "state-resource":
      if (i.name === "oauth" && i.category === "resource" && hasSubscribe(i.staticLine)) return [...HTTP, "oauth-subscribe-admission"];
      // With MCP OAuth off the component registers a plain object with a get handler and no static subscribe.
      if (i.name === "oauth" && i.category === "non-class" && i.staticLine === "") return [...HTTP];
      return `UNMAPPED: state resource ${i.name} (${i.category})`;
    case "mount":
      if (i.urlPath === null) {
        if (i.type === "http") return httpOrderHoldsTheBarrier(i.order) ? [...HTTP, "admin-challenge", "public-handlers-no-identity", "availability-http"] : `UNMAPPED: the any-path HTTP order ${i.order.join(" > ")} does not run the gate, authentication, the policy check, then rest`;
        if (i.type === "upgrade" && i.order.join(",") === "rest") return ["ws-upgrade"];
        if (i.type === "websocket" && i.order.join(",") === "rest") return ["resolver-annotated", "subscribe-admission", "table-subscription"];
        return `UNMAPPED: any-path ${i.type} mount ${i.order.join(" > ")}`;
      }
      if (i.type === "http" && i.urlPath === "/mcp") return ["mcp-pre-dispatch", "mcp-tools-call", "mcp-mapped", "mcp-notification"];
      if (i.type === "http" && /^\/\.well-known\/(jwks\.json|oauth-authorization-server|oauth-protected-resource)$/.test(i.urlPath)) return ["excluded:public-document-mount"];
      return `UNMAPPED: ${i.type} mount at ${i.urlPath}`;
    case "surface": {
      const method = i.id.slice(i.surface.length + 1);
      switch (i.surface) {
        case "native-tool": return [...MCP_CALL];
        case "native-method":
          if (method === "tools/call") return [...MCP_CALL];
          if (method === "tools/list") return ["mcp-pre-dispatch", "mcp-mapped"];
          if (["initialize", "ping", "(unlisted)"].includes(method)) return ["mcp-pre-dispatch"];
          if (method === "notifications/initialized") return ["mcp-notification"];
          if (method === "(endpoint, disabled state)") return ["excluded:mcp-off"];
          return `UNMAPPED: native method ${method}`;
        case "stdio-tool": return ["gate-ed25519"];
        case "a2a-method": return [...HTTP];
        case "oauth-action":
          if (["GET authorize", "POST confirm", "POST token"].includes(method)) return ["excluded:oauth-issuance"];
          if (["POST register", "POST (unlisted)", "GET (unlisted)", "GET (root)"].includes(method)) return [...HTTP];
          return `UNMAPPED: OAuth action ${method}`;
      }
      return `UNMAPPED: unknown surface ${i.surface}`;
    }
  }
}

/** Every identity with no place in the map, and every branch or exclusion name the map uses but does not define. */
export function mapProblems(registration: any, surface: any): string[] {
  const problems: string[] = [];
  for (const i of censusIdentities(registration, surface)) {
    const b = branchesFor(i);
    if (typeof b === "string") { problems.push(`${identityName(i)}: ${b}`); continue; }
    if (b.length === 0) problems.push(`${identityName(i)}: no branch`);
    for (const id of b) {
      if (id.startsWith("excluded:")) { if (!EXCLUSIONS[id.slice(9)]) problems.push(`${identityName(i)}: unknown exclusion ${id}`); }
      else if (!BRANCHES[id]) problems.push(`${identityName(i)}: unknown branch ${id}`);
    }
  }
  return problems;
}
