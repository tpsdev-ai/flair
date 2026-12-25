/**
 * agent-verb-write-3489.test.ts — the answers of resources/agent-verb-write.ts
 * that a real Harper does not produce on demand: an operation that settles
 * without storing anything, a removal that leaves the id stored, a write of the values already stored, a commit that
 * fails, and a commit without a numeric version; what a refusal that staged a
 * write does; and when a call on a context with an open section waits or
 * throws. The other answers are pinned
 * against a real Harper in test/integration/agent-verb-lock-3489.test.ts, except
 * `agent_lock_unavailable`, whose mapping test/unit/agent-write-lock-3489.test.ts
 * holds.
 */
import { expect, mock, test } from "bun:test";
import { agentVerbDouble } from "../helpers/agent-verb-double";

mock.module("harper", () => ({ databases: { flair: {} }, server: {}, Resource: class {} }));

const { writeAgentVerb } = await import("../../resources/agent-verb-write.ts");
const { agentWriteOutcomeUnknown } = await import("../../resources/agent-write-lock.ts");

test("a write that settles without storing anything answers 500 agent_write_not_applied and leaves no fence", async () => {
  for (const stored of [false, true]) {
    const id = `not-applied-${stored}`;
    const rows = new Map<string, any>([[id, { id, runtime: "before" }]]);
    const double = agentVerbDouble(rows);
    (globalThis as any).transaction = double.transaction;
    const result = await writeAgentVerb(
      { context: {}, store: double.store, table: { get: async () => null }, id, admin: false, establishes: false },
      async () => {
        const operation = double.stage(id, { id, runtime: "after" });
        if (!stored) operation.commit = () => {};
        return { kind: "written" as const, value: "written" };
      },
    );
    if (stored) {
      expect(result).toEqual({ kind: "done", value: "written" });
    } else {
      expect(result.kind).toBe("refusal");
      const { response } = result as { response: Response };
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "agent_write_not_applied" });
    }
    expect(rows.get(id).runtime).toBe(stored ? "after" : "before");
    expect(agentWriteOutcomeUnknown(id)).toBe(false);
  }
});

test("a write of the values already stored is applied when the version moved: done, not agent_write_not_applied", async () => {
  const id = "same-values";
  const double = agentVerbDouble(new Map<string, any>([[id, { id, runtime: "before" }]]));
  (globalThis as any).transaction = double.transaction;
  const result = await writeAgentVerb(
    { context: {}, store: double.store, table: { get: async () => null }, id, admin: false, establishes: false },
    async () => {
      double.stage(id, { id, runtime: "before" });
      return { kind: "written" as const, value: "written" };
    },
  );
  expect(result).toEqual({ kind: "done", value: "written" });
});

test("a commit without a numeric version answers 409 stored_row_changed and stores nothing, in the first run and in a later one", async () => {
  for (const firstRun of [true, false]) {
    const id = `no-version-${firstRun}`;
    const rows = new Map<string, any>([[id, { id, runtime: "before" }]]);
    const double = agentVerbDouble(rows);
    (globalThis as any).transaction = double.transaction;
    const result = await writeAgentVerb(
      { context: {}, store: double.store, table: { get: async () => null }, id, admin: false, establishes: false },
      async () => {
        const operation = double.stage(id, { id, runtime: "after" });
        if (firstRun) {
          // Harper has run the operation, and no version was recorded for it.
          operation.saved = true;
        } else {
          let commit = operation.commit;
          Object.defineProperty(operation, "commit", {
            get: () => commit,
            set: (guarded) => { commit = (_version: unknown, entry: unknown) => guarded(undefined, entry); },
          });
        }
        return { kind: "written" as const, value: "written" };
      },
    );
    expect(result.kind).toBe("refusal");
    const { response } = result as { response: Response };
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "stored_row_changed" });
    expect(rows.get(id).runtime).toBe("before");
    expect(agentWriteOutcomeUnknown(id)).toBe(false);
  }
});

test("a removal answers done only when the id is absent afterwards, and removes a row that changed since the read", async () => {
  const cases = [
    { name: "removed", stored: true, remove: true, answer: null },
    { name: "absent before", stored: false, remove: true, answer: null },
    { name: "a changed row, removed", stored: true, changed: true, remove: true, answer: null },
    { name: "kept as it was", stored: true, remove: false, answer: [500, "agent_write_not_applied"] },
    { name: "stored anew", stored: true, remove: false, replaced: true, answer: [409, "stored_row_changed"] },
  ];
  for (const { name, stored, changed, remove, replaced, answer } of cases) {
    const id = `removal-${name}`;
    const rows = new Map<string, any>(stored ? [[id, { id, runtime: "before" }]] : []);
    const double = agentVerbDouble(rows);
    (globalThis as any).transaction = double.transaction;
    const result = await writeAgentVerb(
      { context: {}, store: double.store, table: { get: async () => null }, id, admin: true, establishes: true, removes: true },
      async () => {
        const operation = double.stage(id, { id, runtime: "after" });
        if (changed) operation.entry = { key: id, value: { id, runtime: "changed" }, version: 9 };
        if (!replaced) operation.commit = () => { if (remove) rows.delete(id); };
        return { kind: "written" as const, value: true };
      },
    );
    if (answer === null) {
      expect(result, name).toEqual({ kind: "done", value: true });
    } else {
      expect(result.kind, name).toBe("refusal");
      const { response } = result as { response: Response };
      expect([response.status, await response.json()], name).toEqual([answer[0], { error: answer[1] }]);
    }
    expect(rows.has(id), name).toBe(!remove);
    expect(agentWriteOutcomeUnknown(id), name).toBe(false);
  }
});

test("a refusal that staged a write is an error, and the write is not committed", async () => {
  const id = "refused-with-a-write";
  const rows = new Map<string, any>([[id, { id, runtime: "before" }]]);
  const double = agentVerbDouble(rows);
  (globalThis as any).transaction = double.transaction;
  const call = (stage: boolean) => writeAgentVerb(
    { context: {}, store: double.store, table: { get: async () => null }, id, admin: false, establishes: false },
    async () => {
      if (stage) double.stage(id, { id, runtime: "after" });
      return { kind: "refused" as const, response: new Response(null, { status: 403 }) };
    },
  );
  await expect(call(true)).rejects.toThrow("staged 1 Agent operation");
  expect(rows.get(id).runtime).toBe("before");
  expect(agentWriteOutcomeUnknown(id)).toBe(false);
  expect(((await call(false)) as { response: Response }).response.status).toBe(403);
});

test("a commit that fails answers 503 write_outcome_unknown and fences the id", async () => {
  const id = "commit-fails";
  const rows = new Map<string, any>([[id, { id, runtime: "before" }]]);
  const double = agentVerbDouble(rows);
  (globalThis as any).transaction = double.transaction;
  const result = await writeAgentVerb(
    { context: {}, store: double.store, table: { get: async () => null }, id, admin: false, establishes: false },
    async () => {
      double.stage(id, { id, runtime: "after" }).commit = () => { throw new Error("commit failed"); };
      return { kind: "written" as const, value: "written" };
    },
  );
  expect(result.kind).toBe("refusal");
  const { response } = result as { response: Response };
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: "write_outcome_unknown" });
  expect(agentWriteOutcomeUnknown(id)).toBe(true);
});

/** A writer whose call opens a section on `ctx`, runs `inside` there and writes `id`. */
const sectionsOf = (double: ReturnType<typeof agentVerbDouble>) => (ctx: object, id: string, inside: () => Promise<unknown> = async () => {}) => writeAgentVerb(
  { context: ctx, store: double.store, table: { get: async () => null }, id, admin: false, establishes: false },
  async () => {
    await inside();
    double.stage(id, { id, runtime: "after" });
    return { kind: "written" as const, value: id };
  },
);

test("a call that waits for its turn does not hold its key: another request writes that id meanwhile", async () => {
  const double = agentVerbDouble(new Map<string, any>(["a", "b"].map((id) => [id, { id, runtime: "before" }])));
  (globalThis as any).transaction = double.transaction;
  const section = sectionsOf(double);
  const context = {};
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const first = section(context, "a", () => released);
  const waiting = section(context, "b");
  const other = await section({}, "b");
  release();
  expect(other).toEqual({ kind: "done", value: "b" });
  expect(await Promise.all([first, waiting])).toEqual([{ kind: "done", value: "a" }, { kind: "done", value: "b" }]);
});

test("a call that outlives the section it was started in takes a turn, and a call inside one throws also through another context", async () => {
  const rows = new Map<string, any>(["a", "b", "c"].map((id) => [id, { id, runtime: "before" }]));
  const double = agentVerbDouble(rows);
  (globalThis as any).transaction = double.transaction;
  const section = sectionsOf(double);
  const context = {};

  let ended!: () => void;
  const end = new Promise<void>((resolve) => { ended = resolve; });
  let late!: Promise<unknown>;
  expect(await section(context, "a", async () => { late = end.then(() => section(context, "b")); })).toEqual({ kind: "done", value: "a" });
  ended();
  expect(await late).toEqual({ kind: "done", value: "b" });

  rows.set("a", { id: "a", runtime: "before" });
  rows.set("b", { id: "b", runtime: "before" });
  // Without the throw the inner call waits for a section that waits for it, so
  // the answer is bounded here.
  const nested = section(context, "a", () => section({}, "b", () => section(context, "c"))).then(() => "stored", (error: Error) => error.message);
  const answer = await Promise.race([nested, new Promise<string>((resolve) => setTimeout(resolve, 500, "no answer"))]);
  expect(answer).toContain("a section is already open on this context");
  expect([...rows.values()].map((row) => row.runtime)).toEqual(["before", "before", "before"]);
});
