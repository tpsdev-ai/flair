/**
 * AgentSeed + the admin decision: an agent seeded with role "admin" is an admin
 * once the seed's transaction commits, and not while its create is only staged.
 * resources/agent-auth.ts isAdmin() reads the Agent row at the time of the call.
 */
import { beforeEach, expect, mock, test } from "bun:test";

let agents = new Map<string, any>();
let staged = new Map<string, any>();
let souls = new Map<string, any>();
let memories = new Map<string, any>();
let beforeCommit: () => Promise<void>;
// Calls of the template content check, which reads Memory and MemoryCandidate.
let contentChecks = 0;

mock.module("harper", () => ({
  Resource: class {},
  databases: {
    flair: {
      Agent: {
        get: async (id: string) => agents.get(id),
        put: async (row: any) => { staged.set(row.id, { ...row }); },
        search: async function* () { yield* agents.values(); },
      },
      Soul: {
        get: async (id: string) => souls.get(id),
        put: async (row: any) => { souls.set(row.id, { ...row }); },
      },
      Memory: {
        get: async (id: string) => memories.get(id),
        search: async function* () {},
        put: async (row: any) => { memories.set(row.id, { ...row }); },
      },
      Instance: { search: async function* () {} },
    },
  },
}));
mock.module("../../resources/soul-write-policy.ts", () => ({
  authorizeSoulWrite: async () => ({ auth: { kind: "internal" }, source: "internal", denied: null }),
  refuseSoulWriteContent: async () => { contentChecks += 1; return null; },
  soulProvenance: () => "{}",
}));
mock.module("../../resources/bm25-index-service.ts", () => ({ noteMemoryUpsert: () => {} }));
mock.module("../../resources/skill-write.ts", () => ({
  rejectSkillWritePath: (row: any) => row.content === "refused" ? new Response("refused", { status: 400 }) : null,
}));

(globalThis as any).transaction = async (ctx: any, callback: (ctx: any) => Promise<any>) => {
  const result = await callback(ctx);
  await beforeCommit();
  for (const [id, row] of staged) agents.set(id, row);
  return result;
};

const { AgentSeed } = await import("../../resources/AgentSeed.ts");
const { isAdmin } = await import("../../resources/agent-auth.ts");
const { _resetLocalInstanceIdCacheForTests } = await import("../../resources/instance-identity.ts");

beforeEach(() => {
  agents = new Map();
  staged = new Map();
  souls = new Map();
  memories = new Map();
  contentChecks = 0;
  _resetLocalInstanceIdCacheForTests();
});

for (const refused of [false, true]) {
  test(`AgentSeed: a seeded admin is an admin after the commit and not before it (refused: ${refused})`, async () => {
    let release!: () => void;
    let paused!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => { paused = resolve; });
    beforeCommit = async () => {
      paused();
      await gate;
    };
    const resource: any = new (AgentSeed as any)();
    resource.getContext = () => ({});
    const pending = resource.post({ agentId: "seeded-admin", role: "admin", starterMemories: [{ content: refused ? "refused" : "starter" }] });
    await reached;
    try {
      expect(await isAdmin("seeded-admin")).toBe(false);
    } finally {
      release();
    }
    const result = await pending;
    if (refused) expect(result.status).toBe(400);
    else expect(result.agent.admin).toBe(true);
    expect(await isAdmin("seeded-admin")).toBe(true);
  });
}

// flair#2084: a stored principal whose kind may not act is refused before the
// seed's template is checked, so none of the template's Memory and
// MemoryCandidate reads runs, and nothing is staged.
test("agent-seed:stored-refusal-precedes-template-reads", async () => {
  beforeCommit = async () => {};
  agents.set("dormant", { id: "dormant", name: "dormant", kind: "surface", publicKey: "pk", createdAt: "2026-01-01T00:00:00.000Z" });
  const resource: any = new (AgentSeed as any)();
  resource.getContext = () => ({});
  const result = await resource.post({ agentId: "dormant", kind: "service", soulTemplate: { role: "a role" } });
  expect(result.status).toBe(403);
  expect((await result.json()).error).toBe("surface_principal_dormant");
  expect(contentChecks).toBe(0);
  expect([staged.size, souls.size, memories.size]).toEqual([0, 0, 0]);
});

// An eligible target (absent, or a stored row with no kind) with an
// unsupported supplied kind is refused before the template is checked and
// before anything is staged.
for (const stored of [false, true]) {
  test(`agent-seed:input-refusal-precedes-template-reads (stored row: ${stored})`, async () => {
    beforeCommit = async () => {};
    if (stored) agents.set("eligible", { id: "eligible", name: "eligible", publicKey: "pk", createdAt: "2026-01-01T00:00:00.000Z" });
    const resource: any = new (AgentSeed as any)();
    resource.getContext = () => ({});
    const result = await resource.post({ agentId: "eligible", kind: "surface", soulTemplate: { role: "a role" } });
    expect(result.status).toBe(400);
    expect((await result.json()).error).toBe("invalid_agent_kind");
    expect(contentChecks).toBe(0);
    expect([staged.size, souls.size, memories.size]).toEqual([0, 0, 0]);
  });
}
