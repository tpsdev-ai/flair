/**
 * agent-create-3489.test.ts — flair#3489 slice 2c-iii: `createAgentWithRow`, the
 * one function that writes an Agent row and a companion row together. Runs in
 * its own process with `harper` mocked, over the row double in
 * test/helpers/row-create-double.ts.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

mock.module("harper", () => ({ databases: { flair: {} } }));

const { createAgentWithRow } = await import("../../resources/agent-create.ts");
const { rowCreateTable, installRowCreateTransaction } = await import("../helpers/row-create-double.ts");
const { agentWriteOutcomeUnknown, markAgentWriteOutcomeUnknown, resetAgentWriteOutcomeUnknownForTest } = await import("../../resources/agent-write-lock.ts");

type Tables = {
  agentRows: Map<string, any>;
  alsoRows: Map<string, any>;
  agent: any;
  also: any;
};

const AGENT = {
  id: "agt_test_1",
  name: "agt_test_1",
  kind: "agent",
  status: "active",
  publicKey: "mcp-oauth:sub-a",
  defaultTrustTier: "unverified",
  admin: false,
  createdAt: "2026-01-02T03:04:05.000Z",
};
const ALSO = {
  id: "cred_mcp_test",
  principalId: AGENT.id,
  kind: "idp",
  status: "active",
  idpSubject: "sub-a",
  createdAt: "2026-01-02T03:04:05.000Z",
};

let tables: Tables;
let restoreTransaction: (() => void) | undefined;

function build(): Tables {
  const agentRows = new Map<string, any>();
  const alsoRows = new Map<string, any>();
  return { agentRows, alsoRows, agent: rowCreateTable(agentRows), also: rowCreateTable(alsoRows) };
}

function call(options: { record?: any } = {}) {
  return createAgentWithRow(
    { table: tables.agent, record: { ...AGENT, ...(options.record ?? {}) } },
    { table: tables.also, record: { ...ALSO } },
  );
}

beforeEach(() => {
  tables = build();
  resetAgentWriteOutcomeUnknownForTest(AGENT.id);
});
afterEach(() => {
  restoreTransaction?.();
  restoreTransaction = undefined;
  resetAgentWriteOutcomeUnknownForTest(AGENT.id);
});

describe("created", () => {
  test("both rows are stored, deep-equal to the records", async () => {
    restoreTransaction = installRowCreateTransaction();
    expect(await call()).toEqual({ kind: "created" });
    expect(tables.agentRows.get(AGENT.id)).toEqual(AGENT);
    expect(tables.alsoRows.get(ALSO.id)).toEqual(ALSO);
  });
});

describe("occupied", () => {
  test("a stored companion row is returned, nothing is staged and it is unchanged", async () => {
    restoreTransaction = installRowCreateTransaction();
    tables.alsoRows.set(ALSO.id, { ...ALSO, label: "stored" });
    const outcome = await call();
    expect(outcome.kind).toBe("occupied");
    expect((outcome as any).stored).toEqual({ ...ALSO, label: "stored" });
    expect(tables.agentRows.size).toBe(0);
    expect(tables.alsoRows.get(ALSO.id)).toEqual({ ...ALSO, label: "stored" });
  });
});

describe("a failed stage writes neither row", () => {
  test("the Agent create throws", async () => {
    restoreTransaction = installRowCreateTransaction();
    tables.agent.create = async () => { throw new Error("agent stage failed"); };
    const outcome = await call();
    expect(outcome).toEqual({ kind: "not_created", reason: "agent stage failed" });
    expect(tables.agentRows.size + tables.alsoRows.size).toBe(0);
    expect(agentWriteOutcomeUnknown(AGENT.id)).toBe(false);
  });

  test("the companion create throws", async () => {
    restoreTransaction = installRowCreateTransaction();
    tables.also.create = async () => { throw new Error("credential stage failed"); };
    const outcome = await call();
    expect(outcome).toEqual({ kind: "not_created", reason: "credential stage failed" });
    expect(tables.agentRows.size + tables.alsoRows.size).toBe(0);
  });
});

describe("the per-store staged-entry checks", () => {
  async function expectRefused(store: "agent" | "also", stage: (table: any) => void) {
    restoreTransaction = installRowCreateTransaction();
    stage(tables[store]);
    const outcome = await call();
    expect(outcome.kind).toBe("not_created");
    expect(tables.agentRows.size + tables.alsoRows.size).toBe(0);
  }

  test("an Agent store with no staged entry", async () => {
    await expectRefused("agent", (table) => { table.create = async () => undefined; });
  });

  test("an Agent store with two staged entries", async () => {
    await expectRefused("agent", (table) => {
      const original = table.create;
      table.create = async (record: any, ctx: any) => { await original(record, ctx); return original(record, ctx); };
    });
  });

  test("an Agent entry staged under another id", async () => {
    await expectRefused("agent", (table) => {
      const original = table.create;
      table.create = async (record: any, ctx: any) => original({ ...record, id: "agt_other" }, ctx);
    });
  });

  test("an Agent entry marked skipped", async () => {
    await expectRefused("agent", (table) => {
      const original = table.create;
      table.create = async (record: any, ctx: any) => {
        const write = ctx.transaction.addWrite;
        ctx.transaction.addWrite = (operation: any) => { operation.skipped = true; return write.call(ctx.transaction, operation); };
        return original(record, ctx);
      };
    });
  });

  test("a companion store with no staged entry", async () => {
    await expectRefused("also", (table) => { table.create = async () => undefined; });
  });

  test("a companion store with two staged entries", async () => {
    await expectRefused("also", (table) => {
      const original = table.create;
      table.create = async (record: any, ctx: any) => { await original(record, ctx); return original(record, ctx); };
    });
  });

  test("a companion entry staged under another id", async () => {
    await expectRefused("also", (table) => {
      const original = table.create;
      table.create = async (record: any, ctx: any) => original({ ...record, id: "cred_other" }, ctx);
    });
  });

  test("a companion entry marked skipped", async () => {
    await expectRefused("also", (table) => {
      const original = table.create;
      table.create = async (record: any, ctx: any) => {
        const write = ctx.transaction.addWrite;
        ctx.transaction.addWrite = (operation: any) => { operation.skipped = true; return write.call(ctx.transaction, operation); };
        return original(record, ctx);
      };
    });
  });
});

describe("a row that appears at the commit", () => {
  test("under the Agent id: refused, that row unchanged, the companion absent", async () => {
    const appeared = { ...AGENT, name: "appeared" };
    restoreTransaction = installRowCreateTransaction((record, rows) => {
      if (record.id === AGENT.id) rows.set(AGENT.id, appeared);
    });
    const outcome = await call();
    expect(outcome.kind).toBe("not_created");
    expect((outcome as any).reason).toContain(AGENT.id);
    expect(tables.agentRows.get(AGENT.id)).toEqual(appeared);
    expect(tables.alsoRows.size).toBe(0);
    expect(agentWriteOutcomeUnknown(AGENT.id)).toBe(false);
  });

  test("under the companion id: refused, that row unchanged, the Agent absent", async () => {
    const appeared = { ...ALSO, status: "revoked" };
    restoreTransaction = installRowCreateTransaction((record, rows) => {
      if (record.id === ALSO.id) rows.set(ALSO.id, appeared);
    });
    const outcome = await call();
    expect(outcome.kind).toBe("not_created");
    expect((outcome as any).reason).toContain(ALSO.id);
    expect(tables.alsoRows.get(ALSO.id)).toEqual(appeared);
    expect(tables.agentRows.size).toBe(0);
    expect(agentWriteOutcomeUnknown(AGENT.id)).toBe(false);
  });
});

describe("a row that was stored and deleted again before the commit", () => {
  for (const store of ["agent", "also"] as const) {
    // The double commits this write with version 2.
    for (const [when, version] of [["newer than", 3], ["with the same version as", 2]] as const) {
      test(`a deletion ${when} this write under the ${store} id: neither row is written`, async () => {
        restoreTransaction = installRowCreateTransaction((_record, rows) => {
          if (rows === tables[store].rows) return { value: null, version };
        });
        expect(await call()).toEqual({
          kind: "not_created",
          reason: `a row was stored or deleted under '${store === "agent" ? AGENT.id : ALSO.id}' before the commit`,
        });
        expect(tables.agentRows.size + tables.alsoRows.size).toBe(0);
        expect(agentWriteOutcomeUnknown(AGENT.id)).toBe(false);
      });
    }

    test(`a deletion older than this write under the ${store} id does not stop the create`, async () => {
      restoreTransaction = installRowCreateTransaction((_record, rows) => {
        if (rows === tables[store].rows) return { value: null, version: 1 };
      });
      // The read before staging saw no row, and the deleted one is older.
      expect(await call()).toEqual({ kind: "created" });
      expect(tables.agentRows.size + tables.alsoRows.size).toBe(2);
    });
  }
});

describe("a commit that throws otherwise", () => {
  test("unknown, and the Agent id is fenced", async () => {
    restoreTransaction = installRowCreateTransaction((_record, rows) => {
      if (rows === tables.alsoRows) throw new Error("commit failed");
    });
    const outcome = await call();
    expect(outcome).toEqual({ kind: "unknown" });
    expect(agentWriteOutcomeUnknown(AGENT.id)).toBe(true);
  });
});

describe("the post-settlement checks", () => {
  for (const store of ["agent", "also"] as const) {
    test(`a ${store} write that Harper reports as skipped is unknown and fenced, even when the stored row is equal`, async () => {
      restoreTransaction = installRowCreateTransaction();
      const table = tables[store];
      const create = table.create;
      table.create = async (record: any, ctx: any) => {
        const addWrite = ctx.transaction.addWrite;
        ctx.transaction.addWrite = (operation: any) => {
          const commit = operation.commit;
          operation.commit = (...args: any[]) => { commit(...args); operation.skipped = true; };
          return addWrite.call(ctx.transaction, operation);
        };
        try { return await create(record, ctx); } finally { ctx.transaction.addWrite = addWrite; }
      };
      expect(await call()).toEqual({ kind: "unknown" });
      expect(tables.agentRows.size + tables.alsoRows.size).toBe(2);
      expect(agentWriteOutcomeUnknown(AGENT.id)).toBe(true);
    });

    test(`a differing ${store} read-back is unknown and fenced`, async () => {
      restoreTransaction = installRowCreateTransaction();
      const table = tables[store];
      table.get = async (id: string) => {
        const row = table.rows.get(String(id));
        return row == null ? null : { ...row, status: "deactivated" };
      };
      expect(await call()).toEqual({ kind: "unknown" });
      expect(agentWriteOutcomeUnknown(AGENT.id)).toBe(true);
    });

    test(`a throwing ${store} read-back is unknown and fenced`, async () => {
      restoreTransaction = installRowCreateTransaction();
      const table = tables[store];
      table.get = async (_id: string, ctx?: any) => {
        if (ctx?.transaction == null) throw new Error("read failed");
        return null;
      };
      expect(await call()).toEqual({ kind: "unknown" });
      expect(agentWriteOutcomeUnknown(AGENT.id)).toBe(true);
    });
  }
});

describe("the lock", () => {
  test("the hold limit passes before the commit: nothing is written", async () => {
    const dir = mkdtempSync(join(tmpdir(), "flair-3489-2c-create-pause-"));
    const saved = { ...process.env };
    try {
      process.env.FLAIR_ENABLE_TEST_FAULT_INJECTION = "1";
      process.env.FLAIR_TEST_PAUSE_DIR = dir;
      process.env.FLAIR_TEST_PAUSE_LIMIT_MS = "1600";
      writeFileSync(join(dir, "arm.agent-create-before-commit"), "");
      restoreTransaction = installRowCreateTransaction();
      const started = Date.now();
      expect(await call()).toEqual({ kind: "not_created", reason: "the hold limit expired before the commit" });
      expect(Date.now() - started).toBeGreaterThanOrEqual(1500);
      expect(tables.agentRows.size + tables.alsoRows.size).toBe(0);
      expect(agentWriteOutcomeUnknown(AGENT.id)).toBe(false);
    } finally {
      for (const key of ["FLAIR_ENABLE_TEST_FAULT_INJECTION", "FLAIR_TEST_PAUSE_DIR", "FLAIR_TEST_PAUSE_LIMIT_MS"]) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("a store without a lock is not_created", async () => {
    restoreTransaction = installRowCreateTransaction();
    tables.agent.primaryStore = undefined;
    expect(await call()).toEqual({ kind: "not_created", reason: "the Agent write lock answered unavailable" });
    expect(tables.agentRows.size + tables.alsoRows.size).toBe(0);
  });

  test("an id that is already fenced is not_created", async () => {
    restoreTransaction = installRowCreateTransaction();
    markAgentWriteOutcomeUnknown(AGENT.id);
    expect(await call()).toEqual({ kind: "not_created", reason: "the Agent write lock answered outcome_unknown" });
    expect(tables.agentRows.size + tables.alsoRows.size).toBe(0);
  });

  test("an id whose lock another writer holds is not_created", async () => {
    restoreTransaction = installRowCreateTransaction();
    const key = ["flair-agent-key-register", AGENT.id];
    expect(tables.agent.primaryStore.tryLock(key)).toBe(true);
    try {
      expect(await call()).toEqual({ kind: "not_created", reason: "the Agent write lock answered busy" });
    } finally {
      tables.agent.primaryStore.unlock(key);
    }
    expect(tables.agentRows.size + tables.alsoRows.size).toBe(0);
  }, 20_000);
});
