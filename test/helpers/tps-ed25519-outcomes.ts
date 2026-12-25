import { expect } from "bun:test";

const collections = new Set([
  "Agent", "Asset", "Credential", "Instance", "InstructionVersion", "Integration", "Memory",
  "MemoryCandidate", "MemoryGrant", "MemoryUsage", "Message", "OrgEvent",
  "OrgSkillAssignment", "Relationship", "Soul", "WorkspaceState",
]);

const healthReadinessStatuses = [200, 503] as const;

// A POST-only route (no get(), no allowRead override) answers a verified
// non-admin agent's GET with Harper's 403 AccessViolation: the role check runs
// before the route, and the agent's role cannot read a route that serves no GET.
const POST_ONLY_ROUTE_GET = 403;

export const TPS_GET_ROUTE_STATUS: Record<string, number | readonly number[]> = {
  A2AAdapter: 200,
  Admin: 403,
  AdminConnectors: 403,
  AdminDashboard: 403,
  AdminIdp: 403,
  AdminInstance: 403,
  AdminMemory: 403,
  AdminMemoryCandidates: 403,
  AdminPrincipals: 403,
  Agent: 200,
  AgentAdminMutation: POST_ONLY_ROUTE_GET,
  AgentCard: 400,
  AgentKeyRegister: POST_ONLY_ROUTE_GET,
  AgentKeyRegistration: 403,
  AgentReadPosition: 400,
  AgentSeed: POST_ONLY_ROUTE_GET,
  Asset: 200,
  AttentionQuery: POST_ONLY_ROUTE_GET,
  AutoPromoteCandidates: POST_ONLY_ROUTE_GET,
  BootstrapMemories: POST_ONLY_ROUTE_GET,
  ConsolidateMemories: POST_ONLY_ROUTE_GET,
  Credential: 200,
  FederationInstance: 403,
  FederationPair: POST_ONLY_ROUTE_GET,
  FederationPeers: 403,
  FederationRetries: 403,
  FederationRetry: 403,
  FederationSync: POST_ONLY_ROUTE_GET,
  FeedMemories: 404,
  FeedSouls: 404,
  Health: healthReadinessStatuses,
  HealthDetail: 200,
  IdpConfig: 403,
  Instance: 200,
  InstructionVersion: 200,
  Integration: 200,
  MCPClientMetadata: 400,
  Memory: 200,
  MemoryArchive: POST_ONLY_ROUTE_GET,
  MemoryCandidate: 200,
  MemoryDedupStats: POST_ONLY_ROUTE_GET,
  MemoryGrant: 200,
  MemoryHostSource: 403,
  MemoryMaintenance: POST_ONLY_ROUTE_GET,
  MemoryPurge: POST_ONLY_ROUTE_GET,
  MemoryReindex: POST_ONLY_ROUTE_GET,
  MemoryUsage: 200,
  Message: 200,
  MessageAck: 404,
  MessageDeadLetter: 200,
  MessageInbox: 200,
  MessageSweep: 403,
  OAuthAuthorize: 400,
  OAuthClient: 403,
  OAuthMetadata: 200,
  OAuthRegister: POST_ONLY_ROUTE_GET,
  OAuthRevoke: POST_ONLY_ROUTE_GET,
  OAuthToken: POST_ONLY_ROUTE_GET,
  OrgEvent: 200,
  OrgEventCatchup: 400,
  OrgEventMaintenance: POST_ONLY_ROUTE_GET,
  OrgSkillAssignment: 200,
  PairingToken: 403,
  Peer: 403,
  Presence: 200,
  PromoteMemoryCandidate: POST_ONLY_ROUTE_GET,
  RecordUsage: POST_ONLY_ROUTE_GET,
  ReflectMemories: POST_ONLY_ROUTE_GET,
  Relationship: 200,
  RestoreSkill: POST_ONLY_ROUTE_GET,
  SemanticSearch: POST_ONLY_ROUTE_GET,
  SkillScan: POST_ONLY_ROUTE_GET,
  Soul: 200,
  TeamDirectory: 200,
  WorkspaceLatest: 400,
  WorkspaceState: 200,
  a2a: 200,
  health: 404,
};

export function tpsRoutePath(method: string, path: string): string {
  return method === "GET" && collections.has(path.slice(1)) ? `${path}/` : path;
}

export function tpsRouteBody(path: string): string {
  return ["/A2AAdapter", "/a2a"].includes(path)
    ? JSON.stringify({ jsonrpc: "2.0", id: "tps-route", method: "tasks/list" })
    : "{}";
}

export function assertTpsRouteOutcome(method: string, path: string, status: number, text: string, agentId: string): void {
  const name = path.slice(1);
  const json = () => JSON.parse(text);
  if (status === 200) {
    const body = json();
    expect(body).not.toHaveProperty("error");
    if (Array.isArray(body)) for (const row of body) expect(row).not.toHaveProperty("error");
  }
  if (method === "POST") {
    switch (name) {
      case "FederationPair":
      case "FederationSync":
        expect(status).toBe(400);
        expect(json()).toEqual({ error: name === "FederationPair" ? "instanceId and publicKey required" : "instanceId and records[] required" });
        return;
      case "OAuthAuthorize":
        expect(status).toBe(302);
        expect(text).toBe("");
        return;
      case "Presence":
        expect(status).toBe(200);
        expect(json()).toMatchObject({ ok: true, agentId, presenceStatus: "active" });
        return;
      case "A2AAdapter":
      case "a2a":
        expect(status).toBe(200);
        expect(json()).toMatchObject({ jsonrpc: "2.0", id: "tps-route", result: { type: "tasks" } });
        expect(Array.isArray(json().result.tasks)).toBe(true);
        return;
      default: throw new Error(`Unspecified POST outcome: ${path}`);
    }
  }
  if (method !== "GET" || !Object.hasOwn(TPS_GET_ROUTE_STATUS, name)) {
    throw new Error(`Unspecified outcome: ${method} ${path}`);
  }
  const expected = TPS_GET_ROUTE_STATUS[name];
  if (typeof expected === "number") expect(status).toBe(expected);
  else expect(expected).toContain(status);
  if (status === 404) {
    expect(text).toBe(name === "health" ? "Not found\n" : "");
    return;
  }
  if (status === 403) {
    expect(json()).toMatchObject({ code: "AccessViolation", title: "Unauthorized access to resource", status: 403 });
    return;
  }
  if (name === "Credential") {
    expect(status).toBe(200);
    const rows = json();
    expect(Array.isArray(rows)).toBe(true);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.principalId).toBe(agentId);
      expect(row).not.toHaveProperty("tokenHash");
    }
    return;
  }
  if (collections.has(name) || ["Presence", "MessageInbox", "MessageDeadLetter"].includes(name)) {
    expect(status).toBe(200);
    expect(Array.isArray(json())).toBe(true);
    return;
  }
  if (["AgentCard", "AgentReadPosition", "MCPClientMetadata", "WorkspaceLatest", "OrgEventCatchup"].includes(name)) {
    const field = name === "OrgEventCatchup" ? "participantId" : "agentId";
    expect(status).toBe(400);
    expect(json()).toEqual({ error: `${field} required in path: GET ${path}/{${field}}` });
    return;
  }
  switch (name) {
    case "TeamDirectory":
      expect(json()).toMatchObject({
        entries: expect.any(Array),
        nextCursor: null,
        hasMore: false,
        limit: 50,
        generatedAt: expect.any(String),
      });
      return;
    case "Health":
      expect(json()).toMatchObject({ ok: status === 200 });
      return;
    case "HealthDetail":
      expect(status).toBe(200);
      expect(json()).toMatchObject({ ok: true });
      return;
    case "A2AAdapter":
    case "a2a":
      expect(status).toBe(200);
      expect(json()).toMatchObject({ capabilities: { streaming: true, pushNotifications: false } });
      return;
    case "OAuthAuthorize":
      expect(status).toBe(400);
      expect(json()).toEqual({ error: "unsupported_response_type" });
      return;
    case "OAuthMetadata":
      expect(status).toBe(200);
      expect(typeof json().issuer).toBe("string");
      expect(json().response_types_supported).toContain("code");
      return;
    default:
      throw new Error(`Unspecified GET body: ${path}`);
  }
}
