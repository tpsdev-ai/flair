/**
 * agent-home-2433.test.ts — unit tests for the CLI-side Agent "home instance"
 * rule (flair#2433).
 *
 * The creation paths that write an Agent row through the operations API
 * (Fabric provisioning, MCP enable,
 * `flair mcp grant`) bypass the Agent resource, so they must stamp the home
 * themselves. Everything here is pure, fetch-mocked or served by a loopback
 * node:http server; the real-Harper seam is covered by
 * test/integration/agent-home-2433.test.ts.
 */
import { describe, expect, test, spyOn } from "bun:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  AGENT_HOME_IMMUTABLE_ERROR,
  AGENT_HOME_STAMP_REMEDY,
  agentHomeChangeRefusal,
  agentHomeEndpoint,
  agentRowId,
  isHomeLessAgentRow,
  isForeignAgentHome,
  isSyncOriginatedAgentRow,
  planAgentHomeStamps,
  planAgentHomeWrite,
  readAgentHomeRows,
  readStoredAgentHome,
  readStoredAgentRow,
  resolveTargetInstanceId,
  resolveTargetInstanceIdentity,
  runAgentHomeStamp,
  stampLeftoverLines,
} from "../../src/lib/agent-home.js";
import { describeAgentHomeFinding } from "../../src/doctor-client.js";
import { INSTANCE_ROW_PRUNE_REMEDY } from "../../src/lib/instance-identity-row.js";

describe("guarded write-back home comparison", () => {
  test("a non-empty stored home differs from an unresolved local ID", () => {
    expect(isForeignAgentHome({ originatorInstanceId: "stored-home" }, null)).toBe(true);
    expect(isForeignAgentHome({ originatorInstanceId: "local" }, "local")).toBe(false);
    expect(isForeignAgentHome({ originatorInstanceId: "" }, null)).toBe(false);
  });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Install a fetch that answers by inspecting the request body's `operation`. */
function installOpsFetch(handlers: Partial<Record<string, () => Response>>): {
  calls: Array<{ op?: string; body: any }>;
  restore: () => void;
} {
  const calls: Array<{ op?: string; body: any }> = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (_url: any, opts: any) => {
    const body = opts?.body ? JSON.parse(String(opts.body)) : {};
    calls.push({ op: body?.operation, body });
    const handler = handlers[body?.operation as string];
    if (!handler) throw new Error(`unexpected operation ${body?.operation}`);
    return handler();
  }) as any;
  return { calls, restore: () => { globalThis.fetch = orig; } };
}

describe("planAgentHomeStamps — the remedy's split", () => {
  test("a home-less row with no sync provenance is stampable; a sync-originated row is listed only", () => {
    const rows = [
      { id: "local-a" },
      { id: "local-b", originatorInstanceId: null },
      { id: "imported-c", originatorInstanceId: "", _syncedFrom: "peer-1" },
      { id: "has-home", originatorInstanceId: "inst-x" },
    ];
    const plan = planAgentHomeStamps(rows, "inst-local");
    expect(plan.homeLess).toEqual(["imported-c", "local-a", "local-b"]);
    expect(plan.sync).toEqual(["imported-c"]);
    expect(plan.stampable).toEqual(["local-a", "local-b"]);
  });

  test("_originatorInstanceId alone also marks a row as sync-originated", () => {
    const plan = planAgentHomeStamps([{ id: "a", _originatorInstanceId: "recv" }], "inst-local");
    expect(plan.sync).toEqual(["a"]);
    expect(plan.stampable).toEqual([]);
  });

  test("a row with no usable id is not listed and never stamped", () => {
    const plan = planAgentHomeStamps([{ name: "no-id" }, { id: "" }], "inst-local");
    expect(plan.homeLess).toEqual([]);
    expect(plan.stampable).toEqual([]);
  });
});

describe("runAgentHomeStamp — sync provenance is checked at write time", () => {
  function stampFake(rows: Record<string, Record<string, unknown>>, onRoster: () => void) {
    const writes: Array<{ id: string; body: Record<string, unknown> }> = [];
    const fetchImpl = (async (_url: any, opts: any) => {
      const url = String(_url);
      const body = JSON.parse(String(opts.body));
      if (body.operation === "search_by_value") {
        const out = Object.values(rows).map((r) => ({ ...r }));
        onRoster();
        return jsonResponse(out);
      }
      if (body.operation === "search_by_id") return jsonResponse(rows[body.ids[0]] ? [{ ...rows[body.ids[0]] }] : []);
      if (opts.method === "PATCH" && url.includes("/Agent/")) {
        const id = decodeURIComponent(url.split("/Agent/")[1]);
        writes.push({ id, body });
        const cur = rows[id];
        // The resource's guard: absent -> 404; not home-less or provenance ->
        // an explicit `stamped: false` (no write); else the home is applied and
        // the resource confirms `stamped: true`.
        if (!cur) return jsonResponse({ error: "agent_home_stamp_no_row" }, 404);
        if (isHomeLessAgentRow(cur) && !isSyncOriginatedAgentRow(cur)) {
          cur.originatorInstanceId = "inst-local";
          return jsonResponse({ id, stamped: true });
        }
        return jsonResponse({ id, stamped: false, reason: "ineligible" });
      }
      throw new Error(`unexpected request ${opts.method ?? "POST"} ${body.operation ?? url}`);
    }) as unknown as typeof fetch;
    return { fetchImpl, writes };
  }
  const base = {
    opsUrl: "http://127.0.0.1:1/",
    httpUrl: "http://127.0.0.1:2",
    adminUser: "ops admin",
    authHeader: "Basic x",
    localInstanceId: "inst-local",
    apply: true,
  };

  test("a row that gains sync provenance between the plan and its write is listed, not stamped", async () => {
    const rows: Record<string, Record<string, unknown>> = { "late-sync": { id: "late-sync" }, "still-local": { id: "still-local" } };
    const { fetchImpl, writes } = stampFake(rows, () => { rows["late-sync"]._syncedFrom = "peer-1"; });
    const result = await runAgentHomeStamp({ ...base, fetchImpl });
    expect(result.plan.stampable).toEqual(["late-sync", "still-local"]);
    expect(writes.map((w) => w.id)).toEqual(["still-local"]);
    expect(result.stamped).toEqual(["still-local"]);
    expect(result.skipped).toEqual(["late-sync"]);
    expect(rows["late-sync"].originatorInstanceId ?? null).toBeNull();
  });

  test("a row that gains a home between the plan and its write is listed, never overwritten", async () => {
    const rows: Record<string, Record<string, unknown>> = { "late-home": { id: "late-home" }, "still-local": { id: "still-local" } };
    const { fetchImpl, writes } = stampFake(rows, () => { rows["late-home"].originatorInstanceId = "peer-1"; });
    const result = await runAgentHomeStamp({ ...base, fetchImpl });
    expect(writes.map((w) => w.id)).toEqual(["still-local"]);
    expect(result.stamped).toEqual(["still-local"]);
    expect(result.skipped).toEqual(["late-home"]);
    expect(stampLeftoverLines(result)).toEqual(["     not counted as stamped: late-home"]);
    expect(rows["late-home"].originatorInstanceId).toBe("peer-1");
  });

  test("the write is a guarded PATCH to the Agent resource", async () => {
    const rows: Record<string, Record<string, unknown>> = { "still-local": { id: "still-local" } };
    const { fetchImpl, writes } = stampFake(rows, () => {});
    await runAgentHomeStamp({ ...base, fetchImpl });
    expect(writes).toHaveLength(1);
    expect(Object.keys(writes[0].body).sort()).toEqual(["flairStampHome", "id", "originatorInstanceId"]);
    expect(writes[0].body.flairStampHome).toBe(true);
  });

  test("a row that vanishes between the plan and its write is vanished, not skipped", async () => {
    const rows: Record<string, Record<string, unknown>> = { gone: { id: "gone" }, "still-local": { id: "still-local" } };
    const { fetchImpl, writes } = stampFake(rows, () => { delete rows.gone; });
    const result = await runAgentHomeStamp({ ...base, fetchImpl });
    expect(writes.map((w) => w.id)).toEqual(["still-local"]);
    expect(result.vanished).toEqual(["gone"]);
    expect(result.skipped).toEqual([]);
    const lines = stampLeftoverLines(result);
    expect(lines).toEqual(["     skipped (no longer present): gone"]);
    expect(lines.join("\n")).not.toContain("sync-originated");
  });

  test("a row whose provenance cannot be re-read is not written", async () => {
    const writes: string[] = [];
    const fetchImpl = (async (_url: any, opts: any) => {
      const body = JSON.parse(String(opts.body));
      if (body.operation === "search_by_value") return jsonResponse([{ id: "a" }]);
      if (body.operation === "search_by_id") return jsonResponse({ error: "down" }, 500);
      writes.push(opts.method ?? body.operation);
      return jsonResponse({});
    }) as unknown as typeof fetch;
    await expect(runAgentHomeStamp({ ...base, fetchImpl })).rejects.toThrow("re-read agent 'a'");
    expect(writes).toEqual([]);
  });

  for (const [label, answer] of [
    ["another id", [{ id: "b" }]],
    ["two rows", [{ id: "a" }, { id: "a" }]],
    ["a one-element array whose element has no id", [{ message: "no such row" }]],
    ["a null row", [null]],
    ["a numeric row", [42]],
    ["a nested empty list", [[]]],
  ] as const) {
    test(`a re-read that answers ${label} is unreadable, not a row to stamp`, async () => {
      const writes: string[] = [];
      const fetchImpl = (async (_url: any, opts: any) => {
        const body = JSON.parse(String(opts.body));
        if (body.operation === "search_by_value") return jsonResponse([{ id: "a" }]);
        if (body.operation === "search_by_id") return jsonResponse(answer as unknown);
        writes.push(opts.method ?? body.operation);
        return jsonResponse({ stamped: true });
      }) as unknown as typeof fetch;
      await expect(runAgentHomeStamp({ ...base, fetchImpl })).rejects.toThrow("re-read agent 'a'");
      expect(writes).toEqual([]);
    });
  }

  test("a re-read of the string id \"42\" that answers the number 42 is unreadable, not a row to stamp", async () => {
    const asked: unknown[] = [];
    const writes: string[] = [];
    const fetchImpl = (async (_url: any, opts: any) => {
      const body = JSON.parse(String(opts.body));
      if (body.operation === "search_by_value") return jsonResponse([{ id: "42" }]);
      if (body.operation === "search_by_id") {
        asked.push(body.ids);
        return jsonResponse([{ id: 42 }]);
      }
      writes.push(opts.method ?? body.operation);
      return jsonResponse({ stamped: true });
    }) as unknown as typeof fetch;
    await expect(runAgentHomeStamp({ ...base, fetchImpl })).rejects.toThrow("re-read agent '42'");
    expect(asked).toEqual([["42"]]);
    expect(writes).toEqual([]);
  });

  for (const [label, answer] of [
    ["an empty list", []],
    ["a matching row", [{ id: "a" }]],
  ] as const) {
    test(`a 500 carrying ${label} is unreadable: no PATCH`, async () => {
      const writes: string[] = [];
      const fetchImpl = (async (_url: any, opts: any) => {
        const body = JSON.parse(String(opts.body));
        if (body.operation === "search_by_value") return jsonResponse([{ id: "a" }]);
        if (body.operation === "search_by_id") return jsonResponse(answer as unknown, 500);
        writes.push(opts.method ?? body.operation);
        return jsonResponse({});
      }) as unknown as typeof fetch;
      await expect(runAgentHomeStamp({ ...base, fetchImpl })).rejects.toThrow("re-read agent 'a'");
      expect(writes).toEqual([]);
    });
  }

  test("an error envelope re-read is unreadable: no PATCH", async () => {
    const writes: string[] = [];
    const fetchImpl = (async (_url: any, opts: any) => {
      const body = JSON.parse(String(opts.body));
      if (body.operation === "search_by_value") return jsonResponse([{ id: "a" }]);
      if (body.operation === "search_by_id") return jsonResponse({ error: "read failed", results: [{ id: "a" }] });
      writes.push(opts.method ?? body.operation);
      return jsonResponse({});
    }) as unknown as typeof fetch;
    await expect(runAgentHomeStamp({ ...base, fetchImpl })).rejects.toThrow("re-read agent 'a'");
    expect(writes).toEqual([]);
  });

  for (const [label, answer] of [
    ["a results envelope with an empty array and no error field", { results: [] }],
    ["a results envelope with a matching row and no error field", { results: [{ id: "a" }] }],
  ] as const) {
    test(`a re-read answering ${label} is unreadable: no PATCH`, async () => {
      const writes: string[] = [];
      const fetchImpl = (async (_url: any, opts: any) => {
        const body = JSON.parse(String(opts.body));
        if (body.operation === "search_by_value") return jsonResponse([{ id: "a" }]);
        if (body.operation === "search_by_id") return jsonResponse(answer as unknown);
        writes.push(opts.method ?? body.operation);
        return jsonResponse({});
      }) as unknown as typeof fetch;
      await expect(runAgentHomeStamp({ ...base, fetchImpl })).rejects.toThrow("re-read agent 'a'");
      expect(writes).toEqual([]);
    });
  }

  test("a re-read answering 200 with invalid JSON is unreadable: no PATCH", async () => {
    const writes: string[] = [];
    const fetchImpl = (async (_url: any, opts: any) => {
      const body = JSON.parse(String(opts.body));
      if (body.operation === "search_by_value") return jsonResponse([{ id: "a" }]);
      if (body.operation === "search_by_id") return new Response("not json", { status: 200 });
      writes.push(opts.method ?? body.operation);
      return jsonResponse({});
    }) as unknown as typeof fetch;
    await expect(runAgentHomeStamp({ ...base, fetchImpl })).rejects.toThrow("re-read agent 'a'");
    expect(writes).toEqual([]);
  });

  test("a redirected re-read refuses before any PATCH", async () => {
    const seen: string[] = [];
    let destination = 0;
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
        seen.push(`${req.method} ${body.operation ?? req.url}`);
        if (req.url === "/agent-row") {
          destination += 1;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify([{ id: "a" }]));
          return;
        }
        if (body.operation === "search_by_value") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify([{ id: "a" }]));
          return;
        }
        res.writeHead(307, { location: "/agent-row", "content-type": "application/json" });
        res.end(JSON.stringify([{ id: "a" }]));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      await expect(
        runAgentHomeStamp({ ...base, opsUrl: `http://127.0.0.1:${port}/`, httpUrl: `http://127.0.0.1:${port}`, fetchImpl: fetch }),
      ).rejects.toThrow("Could not re-read agent 'a'");
      expect(seen.some((line) => line.startsWith("PATCH"))).toBe(false);
      expect(destination).toBe(0);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15_000);

  test("a redirected confirmation fails as unconfirmed after an acknowledged PATCH", async () => {
    let patched = false;
    let destination = 0;
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
        if (req.url === "/agent-row") {
          destination += 1;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify([{ id: "a", originatorInstanceId: "inst-local" }]));
          return;
        }
        if (body.operation === "search_by_value") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify([{ id: "a" }]));
          return;
        }
        if (body.operation === "search_by_id") {
          if (!patched) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify([{ id: "a" }]));
            return;
          }
          res.writeHead(307, { location: "/agent-row", "content-type": "application/json" });
          res.end(JSON.stringify([{ id: "a", originatorInstanceId: "inst-local" }]));
          return;
        }
        if (req.method === "PATCH") {
          patched = true;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: "a", stamped: true }));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      await expect(
        runAgentHomeStamp({ ...base, opsUrl: `http://127.0.0.1:${port}/`, httpUrl: `http://127.0.0.1:${port}`, fetchImpl: fetch }),
      ).rejects.toThrow("was not confirmed");
      expect(patched).toBe(true);
      expect(destination).toBe(0);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15_000);

  for (const [label, answer, status] of [
    ["an error envelope with an empty results array", { error: "read failed", results: [] }, 200],
    ["a results envelope with an empty array and no error field", { results: [] }, 200],
    ["a results envelope with this instance's row and no error field", { results: [{ id: "a", originatorInstanceId: "inst-local" }] }, 200],
    ["a successful non-list response", { ok: true }, 200],
    ["a 500 carrying a matching row", [{ id: "a" }], 500],
  ] as const) {
    test(`a confirmation answering ${label} is unconfirmed after an acknowledged PATCH`, async () => {
      let patched = false;
      let reads = 0;
      const fetchImpl = (async (_url: any, opts: any) => {
        const body = JSON.parse(String(opts.body));
        if (body.operation === "search_by_value") return jsonResponse([{ id: "a" }]);
        if (body.operation === "search_by_id") {
          reads += 1;
          if (reads === 1) return jsonResponse([{ id: "a" }]);
          return jsonResponse(answer as unknown, status);
        }
        if (opts.method === "PATCH") {
          patched = true;
          return jsonResponse({ id: "a", stamped: true });
        }
        throw new Error(`unexpected ${opts.method}`);
      }) as unknown as typeof fetch;
      await expect(runAgentHomeStamp({ ...base, fetchImpl })).rejects.toThrow("was not confirmed");
      expect(patched).toBe(true);
    });
  }

  test("a confirmation answering 200 with invalid JSON is unconfirmed after an acknowledged PATCH", async () => {
    let patched = false;
    let reads = 0;
    const fetchImpl = (async (_url: any, opts: any) => {
      const body = JSON.parse(String(opts.body));
      if (body.operation === "search_by_value") return jsonResponse([{ id: "a" }]);
      if (body.operation === "search_by_id") {
        reads += 1;
        if (reads === 1) return jsonResponse([{ id: "a" }]);
        return new Response("not json", { status: 200 });
      }
      if (opts.method === "PATCH") {
        patched = true;
        return jsonResponse({ id: "a", stamped: true });
      }
      throw new Error(`unexpected ${opts.method}`);
    }) as unknown as typeof fetch;
    await expect(runAgentHomeStamp({ ...base, fetchImpl })).rejects.toThrow("was not confirmed");
    expect(patched).toBe(true);
  });

  test("a stamp the resource refuses (row gone) is reported vanished", async () => {
    // The row is present at the CLI's re-read but gone when the resource runs
    // (a 404): a stamp never creates, so it is vanished, not stamped.
    let patched = false;
    const fetchImpl = (async (_url: any, opts: any) => {
      const body = JSON.parse(String(opts.body));
      if (body.operation === "search_by_value") return jsonResponse([{ id: "a" }]);
      if (body.operation === "search_by_id") return jsonResponse(patched ? [] : [{ id: "a" }]);
      if (opts.method === "PATCH") { patched = true; return new Response("", { status: 404 }); }
      throw new Error(`unexpected ${opts.method}`);
    }) as unknown as typeof fetch;
    const result = await runAgentHomeStamp({ ...base, fetchImpl });
    expect(result.vanished).toEqual(["a"]);
    expect(result.stamped).toEqual([]);
  });

  test("a merge that lands after the stamp is reported skipped, not stamped", async () => {
    // The PATCH writes, then a federation merge overwrites the row before the
    // CLI's read-back: the row is peer-homed with provenance, so it is skipped.
    let patched = false;
    const fetchImpl = (async (_url: any, opts: any) => {
      const body = JSON.parse(String(opts.body));
      if (body.operation === "search_by_value") return jsonResponse([{ id: "a" }]);
      if (body.operation === "search_by_id") {
        return jsonResponse(patched ? [{ id: "a", originatorInstanceId: "peer-1", _syncedFrom: "peer-1" }] : [{ id: "a" }]);
      }
      if (opts.method === "PATCH") { patched = true; return jsonResponse({ id: "a", stamped: true }); }
      throw new Error(`unexpected ${opts.method}`);
    }) as unknown as typeof fetch;
    const result = await runAgentHomeStamp({ ...base, fetchImpl });
    expect(result.stamped).toEqual([]);
    expect(result.skipped).toEqual(["a"]);
  });

  test("a stamp the resource did not apply is not counted, even if the read-back shows this instance's home", async () => {
    // Another writer set the SAME local home between the CLI's re-read and the
    // resource's write. The resource's guard sees a stored home and reports
    // `stamped: false` WITHOUT patching; the read-back equals the local id, so a
    // read-back-only check would wrongly count it. The resource's confirmation
    // is what keeps it out of `stamped`.
    let patched = false;
    const fetchImpl = (async (_url: any, opts: any) => {
      const body = JSON.parse(String(opts.body));
      if (body.operation === "search_by_value") return jsonResponse([{ id: "a" }]);
      if (body.operation === "search_by_id") {
        // Home-less at the CLI's pre-PATCH re-read; after the resource reports
        // ineligible, a competing writer's SAME local home is visible.
        return jsonResponse(patched ? [{ id: "a", originatorInstanceId: "inst-local" }] : [{ id: "a" }]);
      }
      if (opts.method === "PATCH") { patched = true; return jsonResponse({ id: "a", stamped: false, reason: "ineligible" }); }
      throw new Error(`unexpected ${opts.method}`);
    }) as unknown as typeof fetch;
    const result = await runAgentHomeStamp({ ...base, fetchImpl });
    expect(patched).toBe(true);
    expect(result.stamped).toEqual([]);
    expect(result.skipped).toEqual(["a"]);
  });
});

describe("isHomeLessAgentRow / isSyncOriginatedAgentRow / agentRowId", () => {
  test("null, absent and empty homes all read as home-less", () => {
    expect(isHomeLessAgentRow({ id: "a" })).toBe(true);
    expect(isHomeLessAgentRow({ id: "a", originatorInstanceId: null })).toBe(true);
    expect(isHomeLessAgentRow({ id: "a", originatorInstanceId: "" })).toBe(true);
    expect(isHomeLessAgentRow({ id: "a", originatorInstanceId: "inst" })).toBe(false);
  });

  test("sync provenance is a non-empty _syncedFrom or _originatorInstanceId", () => {
    expect(isSyncOriginatedAgentRow({ _syncedFrom: "peer" })).toBe(true);
    expect(isSyncOriginatedAgentRow({ _originatorInstanceId: "recv" })).toBe(true);
    expect(isSyncOriginatedAgentRow({ _syncedFrom: "" })).toBe(false);
    expect(isSyncOriginatedAgentRow({})).toBe(false);
    expect(isSyncOriginatedAgentRow(null)).toBe(false);
  });

  test("agentRowId accepts only a non-empty string id", () => {
    expect(agentRowId({ id: "a" })).toBe("a");
    expect(agentRowId({ id: 5 as unknown as string })).toBeNull();
    expect(agentRowId({ id: "" })).toBeNull();
    expect(agentRowId({})).toBeNull();
  });
});

describe("describeAgentHomeFinding — what doctor prints", () => {
  test("no home-less row → no finding", () => {
    expect(describeAgentHomeFinding([{ id: "a", originatorInstanceId: "inst" }], { kind: "one", id: "inst" })).toBeNull();
  });

  test("an identity and a home-less row is an advisory, not counted, naming the remedy and the stamps/lists split", () => {
    const finding = describeAgentHomeFinding(
      [{ id: "a" }, { id: "b", _syncedFrom: "peer" }],
      { kind: "one", id: "inst-local" },
    );
    expect(finding).not.toBeNull();
    expect(finding!.severity).toBe("advisory");
    expect(finding!.isIssue).toBe(false);
    expect(finding!.homeLessIds).toEqual(["a", "b"]);
    expect(finding!.stampableIds).toEqual(["a"]);
    expect(finding!.syncIds).toEqual(["b"]);
    expect(finding!.fixHint).toBe(AGENT_HOME_STAMP_REMEDY);
    expect(finding!.message).toContain("inst-local");
    expect(finding!.message).toContain("federation");
  });

  test("a fresh instance (no Instance row) is info and not counted", () => {
    const finding = describeAgentHomeFinding([{ id: "a" }], { kind: "none" });
    expect(finding).not.toBeNull();
    expect(finding!.severity).toBe("info");
    expect(finding!.isIssue).toBe(false);
    expect(finding!.message).toContain("no Instance row");
    expect(finding!.message).toContain("local-origin");
  });

  test("several Instance rows is info, not counted, and names the prune remedy", () => {
    const finding = describeAgentHomeFinding([{ id: "a" }], { kind: "multiple", count: 2 });
    expect(finding).not.toBeNull();
    expect(finding!.severity).toBe("info");
    expect(finding!.isIssue).toBe(false);
    expect(finding!.message).toContain("2 Instance rows");
    expect(finding!.fixHint).toContain(INSTANCE_ROW_PRUNE_REMEDY);
  });

  test("an unreadable Instance table is info and not counted", () => {
    const finding = describeAgentHomeFinding([{ id: "a" }], { kind: "unreadable" });
    expect(finding!.severity).toBe("info");
    expect(finding!.isIssue).toBe(false);
  });
});

describe("planAgentHomeWrite — the home is immutable after create", () => {
  test("a new id proceeds and stamps the resolved home", () => {
    expect(planAgentHomeWrite({ state: "absent" }, "inst-local", "a")).toEqual({ refuse: false, stamp: true, home: "inst-local" });
  });

  test("a stored home equal to the next one proceeds without writing a home", () => {
    expect(planAgentHomeWrite({ state: "found", home: "inst-local" }, "inst-local", "a")).toEqual({ refuse: false, stamp: false, home: "inst-local" });
  });

  test("a stored NULL home is left untouched by principal add", () => {
    const plan = planAgentHomeWrite({ state: "found", home: null }, "inst-local", "a");
    expect(plan.refuse).toBe(false);
    if (!plan.refuse) expect(plan.stamp).toBe(false);
  });

  test("a stored home with no resolved next home proceeds without writing a home", () => {
    expect(planAgentHomeWrite({ state: "found", home: "inst-stored" }, null, "a")).toEqual({ refuse: false, stamp: false, home: null });
  });

  test("a stored home and a different non-null next home is REFUSED with the named error", () => {
    const plan = planAgentHomeWrite({ state: "found", home: "inst-x" }, "inst-y", "a");
    expect(plan.refuse).toBe(true);
    if (plan.refuse) expect(plan.message).toContain(AGENT_HOME_IMMUTABLE_ERROR);
  });

  test("a stored home that differs is REFUSED with the named error", () => {
    const plan = planAgentHomeWrite({ state: "found", home: "inst-other" }, "inst-local", "a");
    expect(plan.refuse).toBe(true);
    if (plan.refuse) {
      expect(plan.message).toContain(AGENT_HOME_IMMUTABLE_ERROR);
      expect(plan.message).toContain("inst-other");
      expect(plan.message).toContain("inst-local");
    }
  });

  test("an unreadable read is refused, never treated as no home", () => {
    const plan = planAgentHomeWrite({ state: "unreadable", reason: "HTTP 500" }, "inst-local", "a");
    expect(plan.refuse).toBe(true);
    if (plan.refuse) expect(plan.message).toContain("HTTP 500");
  });
});

describe("agentHomeChangeRefusal", () => {
  test("names the error code and both values", () => {
    const message = agentHomeChangeRefusal("agent-a", "inst-old", "inst-new");
    expect(message).toContain(AGENT_HOME_IMMUTABLE_ERROR);
    expect(message).toContain("inst-old");
    expect(message).toContain("inst-new");
    expect(message).toContain("immutable");
  });
});

describe("resolveTargetInstanceId — the one shared decision over the ops API", () => {
  test("exactly one Instance row → its id", async () => {
    const f = installOpsFetch({ sql: () => jsonResponse([{ id: "inst-local", role: "hub" }]) });
    try {
      const id = await resolveTargetInstanceId(agentHomeEndpoint(19925, "admin", "pw"));
      expect(id).toBe("inst-local");
    } finally {
      f.restore();
    }
  });

  test("no Instance row → null (the local-origin state, never invented)", async () => {
    const f = installOpsFetch({ sql: () => jsonResponse([]) });
    try {
      expect(await resolveTargetInstanceId(agentHomeEndpoint(19925, "admin", "pw"))).toBeNull();
    } finally {
      f.restore();
    }
  });

  test("several Instance rows → null (no canonical identity)", async () => {
    const f = installOpsFetch({ sql: () => jsonResponse([{ id: "a" }, { id: "b" }]) });
    try {
      expect(await resolveTargetInstanceId(agentHomeEndpoint(19925, "admin", "pw"))).toBeNull();
    } finally {
      f.restore();
    }
  });

  test("a read that FAILED → null, not a fabricated id", async () => {
    const f = installOpsFetch({ sql: () => jsonResponse({ error: "nope" }, 503) });
    const errors: unknown[] = [];
    const origError = console.error;
    console.error = (...a: unknown[]) => { errors.push(a); };
    try {
      expect(await resolveTargetInstanceId(agentHomeEndpoint(19925, "admin", "pw"))).toBeNull();
      expect(errors.length).toBe(1);
    } finally {
      console.error = origError;
      f.restore();
    }
  });

  for (const [name, answer, reason] of [
    ["the server refuses it", () => new Response("Error: no\n    at read (/srv/a.js:1:1) url-pass admin:ops-pass", { status: 503 }), "HTTP 503"],
    ["the answer is not a row list", () => jsonResponse({ note: "ops-pass" }), "HTTP 200 without a readable row list"],
    ["the connection fails", () => { throw new TypeError("fetch failed http://ops:url-pass@127.0.0.1", { cause: { code: "ECONNREFUSED" } }); }, "ECONNREFUSED"],
    ["the failure has only a name", () => { throw new TypeError("no url-pass"); }, "TypeError"],
    ["the failure has no label", () => { throw "url-pass"; }, "request failed"],
  ] as const) {
    test(`a failed read prints one line with the URL and the reason: ${name}`, async () => {
      const printed = spyOn(console, "error").mockImplementation(() => {});
      try {
        const endpoint = agentHomeEndpoint("http://ops:url-pass@127.0.0.1:19925/", "admin", "ops-pass", (async () => answer()) as unknown as typeof fetch);
        expect(await resolveTargetInstanceIdentity(endpoint)).toEqual({ kind: "unreadable" });
        expect(printed.mock.calls).toEqual([[
          "Agent home: the target instance's Instance row could not be read " +
            `(http://127.0.0.1:19925/: ${reason})`,
        ]]);
      } finally {
        printed.mockRestore();
      }
    });
  }
});

describe("readStoredAgentHome — absent / found / unreadable are distinct", () => {
  const args = { opsUrl: "http://127.0.0.1:19925/", authHeader: "Basic x", id: "agent-a" };

  test("no row → absent", async () => {
    const f = installOpsFetch({ search_by_id: () => jsonResponse([]) });
    try {
      expect(await readStoredAgentHome(args)).toEqual({ state: "absent" });
    } finally {
      f.restore();
    }
  });

  test("a row with a home → found with the value", async () => {
    const f = installOpsFetch({ search_by_id: () => jsonResponse([{ id: "agent-a", originatorInstanceId: "inst-x" }]) });
    try {
      expect(await readStoredAgentHome(args)).toEqual({ state: "found", home: "inst-x" });
    } finally {
      f.restore();
    }
  });

  test("a row with a null home → found with null", async () => {
    const f = installOpsFetch({ search_by_id: () => jsonResponse([{ id: "agent-a", originatorInstanceId: null }]) });
    try {
      expect(await readStoredAgentHome(args)).toEqual({ state: "found", home: null });
    } finally {
      f.restore();
    }
  });

  test("a non-OK response → unreadable, never absent", async () => {
    const f = installOpsFetch({ search_by_id: () => jsonResponse({ error: "boom" }, 500) });
    try {
      const read = await readStoredAgentHome(args);
      expect(read.state).toBe("unreadable");
    } finally {
      f.restore();
    }
  });

  test("a thrown fetch → unreadable", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => { throw new Error("down"); }) as any;
    try {
      const read = await readStoredAgentHome(args);
      expect(read.state).toBe("unreadable");
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("a row for another id → unreadable, never that row's home", async () => {
    const f = installOpsFetch({ search_by_id: () => jsonResponse([{ id: "agent-b", originatorInstanceId: "inst-x" }]) });
    try {
      const read = await readStoredAgentHome(args);
      expect(read.state).toBe("unreadable");
    } finally {
      f.restore();
    }
  });

  test("the number 42 answering the string id \"42\" → unreadable, never that row's home", async () => {
    const f = installOpsFetch({ search_by_id: () => jsonResponse([{ id: 42 }]) });
    try {
      const read = await readStoredAgentHome({ ...args, id: "42" });
      expect(f.calls.map((c) => c.body.ids)).toEqual([["42"]]);
      expect(read.state).toBe("unreadable");
    } finally {
      f.restore();
    }
  });

  test("more than one row for the id → unreadable", async () => {
    const f = installOpsFetch({ search_by_id: () => jsonResponse([{ id: "agent-a", originatorInstanceId: "inst-x" }, { id: "agent-a", originatorInstanceId: "inst-y" }]) });
    try {
      const read = await readStoredAgentHome(args);
      expect(read.state).toBe("unreadable");
    } finally {
      f.restore();
    }
  });

  test("a one-element array whose element has no id → unreadable, not a row with no home", async () => {
    const f = installOpsFetch({ search_by_id: () => jsonResponse([{ message: "no such row" }]) });
    try {
      const read = await readStoredAgentHome(args);
      expect(read.state).toBe("unreadable");
    } finally {
      f.restore();
    }
  });

  test("a 202 response without a row list reports 202", async () => {
    const f = installOpsFetch({ search_by_id: () => jsonResponse({ ok: true }, 202) });
    try {
      const read = await readStoredAgentHome(args);
      expect(read.state).toBe("unreadable");
      expect(read.state === "unreadable" && read.reason).toContain("answered 202 with no row list");
    } finally {
      f.restore();
    }
  });

  test("a 200 with invalid JSON → unreadable, never absent", async () => {
    const f = installOpsFetch({ search_by_id: () => new Response("not json", { status: 200 }) });
    try {
      expect((await readStoredAgentHome(args)).state).toBe("unreadable");
    } finally {
      f.restore();
    }
  });

  for (const [label, body, status] of [
    ["an error envelope with an empty results array", { error: "read failed", results: [] }, 200],
    ["an error envelope with a matching row", { error: "read failed", results: [{ id: "agent-a", originatorInstanceId: "inst-x" }] }, 200],
    ["a results envelope with an empty array and no error field", { results: [] }, 200],
    ["a results envelope with a matching row and no error field", { results: [{ id: "agent-a" }] }, 200],
    ["a 500 carrying an empty list", [], 500],
    ["a 500 carrying a matching row", [{ id: "agent-a", originatorInstanceId: "inst-x" }], 500],
    ["a null row", [null], 200],
    ["a numeric row", [42], 200],
    ["a nested empty list", [[]], 200],
  ] as const) {
    test(`${label} is unreadable, never absent or found`, async () => {
      const f = installOpsFetch({ search_by_id: () => jsonResponse(body as unknown, status) });
      try {
        expect((await readStoredAgentHome(args)).state).toBe("unreadable");
      } finally {
        f.restore();
      }
    });
  }

  test("a 307 is not followed: the read reports unreadable", async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(req.url ?? "/");
      req.resume();
      req.on("end", () => {
        if (req.url === "/found") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify([{ id: "agent-a", originatorInstanceId: "inst-x" }]));
          return;
        }
        res.writeHead(307, { location: "/found", "content-type": "application/json" });
        res.end(JSON.stringify([{ id: "agent-a", originatorInstanceId: "inst-x" }]));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const read = await readStoredAgentHome({ opsUrl: `http://127.0.0.1:${port}/`, authHeader: "Basic x", id: "agent-a" });
      expect(read.state).toBe("unreadable");
      expect(seen).toEqual(["/"]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15_000);
});

describe("readStoredAgentRow — the whole row, and an absent kind is eligible while null is not", () => {
  const args = { opsUrl: "http://127.0.0.1:19925/", authHeader: "Basic x", id: "agent-a" };

  async function readWith(row: unknown): Promise<{ body: any; read: Awaited<ReturnType<typeof readStoredAgentRow>> }> {
    const orig = globalThis.fetch;
    let body: any;
    globalThis.fetch = (async (_url: any, opts: any) => {
      body = JSON.parse(String(opts?.body));
      return jsonResponse(row);
    }) as any;
    try {
      const read = await readStoredAgentRow(args);
      return { body, read };
    } finally {
      globalThis.fetch = orig;
    }
  }

  test("asks for [\"*\"] so a missing kind stays absent, not null", async () => {
    const { body, read } = await readWith([{ id: "agent-a", name: "agent-a" }]);
    expect(body.get_attributes).toEqual(["*"]);
    expect(read).toEqual({ state: "found", row: { id: "agent-a", name: "agent-a" }, kindRefusal: null });
  });

  test("an explicit null kind is refused principal_policy_invalid", async () => {
    const { read } = await readWith([{ id: "agent-a", kind: null }]);
    expect(read.state).toBe("found");
    expect(read.state === "found" && read.kindRefusal).toBe("principal_policy_invalid");
  });

  test("a surface kind is refused surface_principal_dormant", async () => {
    const { read } = await readWith([{ id: "agent-a", kind: "surface" }]);
    expect(read.state).toBe("found");
    expect(read.state === "found" && read.kindRefusal).toBe("surface_principal_dormant");
  });

  test("a row for another id is unreadable, never that row", async () => {
    const { read } = await readWith([{ id: "agent-b", kind: "agent" }]);
    expect(read.state).toBe("unreadable");
  });

  test("the number 42 answering the string id \"42\" is unreadable, never that row", async () => {
    const orig = globalThis.fetch;
    const asked: unknown[] = [];
    globalThis.fetch = (async (_url: any, opts: any) => {
      asked.push(JSON.parse(String(opts?.body)).ids);
      return jsonResponse([{ id: 42 }]);
    }) as any;
    try {
      const read = await readStoredAgentRow({ ...args, id: "42" });
      expect(asked).toEqual([["42"]]);
      expect(read.state).toBe("unreadable");
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("no row → absent", async () => {
    const { read } = await readWith([]);
    expect(read).toEqual({ state: "absent" });
  });

  async function readAnswering(answer: () => Response): Promise<Awaited<ReturnType<typeof readStoredAgentRow>>> {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => answer()) as any;
    try {
      return await readStoredAgentRow(args);
    } finally {
      globalThis.fetch = orig;
    }
  }

  test("a thrown fetch is unreadable", async () => {
    const read = await readAnswering(() => { throw new TypeError("connect ECONNREFUSED"); });
    expect(read.state).toBe("unreadable");
  });

  test("a non-OK status is unreadable", async () => {
    const read = await readAnswering(() => jsonResponse({ error: "unavailable" }, 503));
    expect(read.state).toBe("unreadable");
    expect(read.state === "unreadable" && read.reason).toBe("HTTP 503");
  });

  test("a 307 is not followed: the whole-row read reports unreadable", async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(req.url ?? "/");
      req.resume();
      req.on("end", () => {
        if (req.url === "/agent-row") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify([{ id: "agent-a", kind: "agent" }]));
          return;
        }
        res.writeHead(307, { location: "/agent-row", "content-type": "application/json" });
        res.end(JSON.stringify([{ id: "agent-a", kind: "agent" }]));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const read = await readStoredAgentRow({ opsUrl: `http://127.0.0.1:${port}/`, authHeader: "Basic x", id: "agent-a" });
      expect(read.state).toBe("unreadable");
      expect(seen).toEqual(["/"]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15_000);

  test("malformed JSON is unreadable", async () => {
    const read = await readAnswering(() => new Response("not json", { status: 200 }));
    expect(read.state).toBe("unreadable");
  });

  test("a successful non-list response is unreadable", async () => {
    const read = await readAnswering(() => jsonResponse({ ok: true }));
    expect(read.state).toBe("unreadable");
    expect(read.state === "unreadable" && read.reason).toContain("answered 200 with no row list");
  });

  test("a 202 with no row list names the status it answered", async () => {
    const read = await readAnswering(() => jsonResponse({ ok: true }, 202));
    expect(read.state).toBe("unreadable");
    expect(read.state === "unreadable" && read.reason).toContain("answered 202 with no row list");
  });

  for (const [label, body, status] of [
    ["an error envelope with an empty results array", { error: "read failed", results: [] }, 200],
    ["an error envelope with a matching row", { error: "read failed", results: [{ id: "agent-a", kind: "agent" }] }, 200],
    ["a results envelope with an empty array and no error field", { results: [] }, 200],
    ["a results envelope with a matching row and no error field", { results: [{ id: "agent-a" }] }, 200],
    ["a 500 carrying an empty list", [], 500],
    ["a 500 carrying a matching row", [{ id: "agent-a", kind: "agent" }], 500],
    ["a null row", [null], 200],
    ["a numeric row", [42], 200],
    ["a nested empty list", [[]], 200],
  ] as const) {
    test(`${label} is unreadable`, async () => {
      const read = await readAnswering(() => jsonResponse(body as unknown, status));
      expect(read.state).toBe("unreadable");
    });
  }

  test("a one-element array whose element has no id is unreadable", async () => {
    const read = await readAnswering(() => jsonResponse([{ message: "no such row" }]));
    expect(read.state).toBe("unreadable");
  });

  test("more than one row for the id is unreadable", async () => {
    const read = await readAnswering(() => jsonResponse([{ id: "agent-a", kind: "agent" }, { id: "agent-a", kind: "agent" }]));
    expect(read.state).toBe("unreadable");
  });
});

describe("readAgentHomeRows", () => {
  const args = { opsUrl: "http://127.0.0.1:19925/", authHeader: "Basic x" };

  test("returns the row list on a successful read", async () => {
    const f = installOpsFetch({ search_by_value: () => jsonResponse([{ id: "a" }, { id: "b" }]) });
    try {
      expect(await readAgentHomeRows(args)).toEqual([{ id: "a" }, { id: "b" }]);
    } finally {
      f.restore();
    }
  });

  test("a non-OK response → null (a failed read is never 'no rows')", async () => {
    const f = installOpsFetch({ search_by_value: () => jsonResponse({ error: "x" }, 503) });
    try {
      expect(await readAgentHomeRows(args)).toBeNull();
    } finally {
      f.restore();
    }
  });
});

describe("agentHomeEndpoint", () => {
  test("a numeric port builds a loopback URL; credentials ride when a pass is given", () => {
    const withPass = agentHomeEndpoint(19925, "admin", "pw");
    expect(withPass.opsUrl).toBe("http://127.0.0.1:19925");
    expect(withPass.credentials).toEqual({ user: "admin", pass: "pw" });
    const without = agentHomeEndpoint(19925, "admin");
    expect(without.credentials).toBeUndefined();
  });
});

describe("seedAgentViaOpsApi stamps the home only when the caller resolved one", () => {
  // Harper's answer to an insert that wrote "agent-a" (flair#2084: a
  // duplicate or an unconfirmed success requires the stored-row read).
  const confirmedInsert = () => Response.json({ message: "inserted 1 of 1 records", inserted_hashes: ["agent-a"], skipped_hashes: [] });
  test("the insert body carries the home instance id", async () => {
    const { seedAgentViaOpsApi } = await import("../../src/cli.js");
    const bodies: any[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_url: any, opts: any) => {
      bodies.push(JSON.parse(String(opts.body)));
      return confirmedInsert();
    }) as any;
    try {
      await seedAgentViaOpsApi(19925, "agent-a", "pubkey", "admin", "pw", undefined, "inst-local");
      const record = bodies[bodies.length - 1].records[0];
      expect(record.originatorInstanceId).toBe("inst-local");
      expect(bodies[bodies.length - 1].operation).toBe("insert");
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("with no resolved home the field is left off the row (unchanged pre-fix shape)", async () => {
    const { seedAgentViaOpsApi } = await import("../../src/cli.js");
    const bodies: any[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_url: any, opts: any) => {
      bodies.push(JSON.parse(String(opts.body)));
      return confirmedInsert();
    }) as any;
    try {
      await seedAgentViaOpsApi(19925, "agent-a", "pubkey", "admin", "pw");
      expect("originatorInstanceId" in bodies[bodies.length - 1].records[0]).toBe(false);
    } finally {
      globalThis.fetch = orig;
    }
  });
});

describe("runAgentHomeStamp — a refused stamp is sent again at once", () => {
  const authHeader = `Basic ${Buffer.from("ops admin:stub-pass-3660").toString("base64")}`;
  const base = {
    opsUrl: "http://127.0.0.1:19999/",
    httpUrl: "http://127.0.0.1:19998",
    adminUser: "ops admin",
    authHeader,
    localInstanceId: "inst-local",
    apply: true,
  };

  /** A fetch that answers every stamp with the next queued answer, and counts the sends. */
  function refusingFake(answers: Array<(signal: AbortSignal) => Response | Promise<Response>>) {
    let sent = 0;
    let applied = false;
    const fetchImpl = (async (_url: any, opts: any) => {
      const url = String(_url);
      const body = opts?.body ? JSON.parse(String(opts.body)) : {};
      const row = () => ({ id: "agent-a", ...(applied ? { originatorInstanceId: "inst-local" } : {}) });
      if (body.operation === "search_by_value") return jsonResponse([row()]);
      if (body.operation === "search_by_id") {
        return jsonResponse(body.ids[0] === "agent-a" ? [row()] : []);
      }
      if (opts.method === "PATCH" && url.includes("/Agent/")) {
        const answer = answers[Math.min(sent, answers.length - 1)];
        sent += 1;
        const res = await answer(opts.signal);
        if (res.ok) {
          const answerBody = await res.clone().json().catch(() => null) as { stamped?: unknown } | null;
          if (answerBody?.stamped === true) applied = true;
        }
        return res;
      }
      throw new Error(`unexpected request ${opts.method ?? "POST"} ${body.operation ?? url}`);
    }) as unknown as typeof fetch;
    return { fetchImpl, sent: () => sent };
  }

  test("busy twice, then stamped: three PATCHes and the row is counted", async () => {
    const { fetchImpl, sent } = refusingFake([
      () => jsonResponse({ error: "agent_busy" }, 503),
      () => jsonResponse({ error: "agent_busy" }, 503),
      () => jsonResponse({ id: "agent-a", stamped: true }),
    ]);
    const result = await runAgentHomeStamp({ ...base, fetchImpl });
    expect(sent()).toBe(3);
    expect(result.stamped).toEqual(["agent-a"]);
    expect(result.skipped).toEqual([]);
  });

  test("a row changed under one attempt, then stamped:false is a skip, not an error", async () => {
    const { fetchImpl, sent } = refusingFake([
      () => jsonResponse({ error: "stored_row_changed" }, 409),
      () => jsonResponse({ id: "agent-a", stamped: false, reason: "ineligible" }),
    ]);
    const result = await runAgentHomeStamp({ ...base, fetchImpl });
    expect(sent()).toBe(2);
    expect(result.stamped).toEqual([]);
    expect(result.skipped).toEqual(["agent-a"]);
  });

  test("busy every time: the fourth answer is the error, exactly four PATCHes", async () => {
    const { fetchImpl, sent } = refusingFake([() => jsonResponse({ error: "agent_busy" }, 503)]);
    await expect(runAgentHomeStamp({ ...base, fetchImpl })).rejects.toThrow("agent 'agent-a': HTTP 503: agent_busy");
    expect(sent()).toBe(4);
  });

  for (const [name, answer] of [
    ["409 agent_home_stamp_no_instance", () => jsonResponse({ error: "agent_home_stamp_no_instance" }, 409)],
    ["503 agent_lock_unavailable", () => jsonResponse({ error: "agent_lock_unavailable" }, 503)],
    ["409 agent_busy", () => jsonResponse({ error: "agent_busy" }, 409)],
    ["503 stored_row_changed", () => jsonResponse({ error: "stored_row_changed" }, 503)],
    ["a body that is not JSON", () => new Response("not json", { status: 503 })],
  ] as const) {
    test(`${name} is sent once`, async () => {
      const { fetchImpl, sent } = refusingFake([answer]);
      const error = await runAgentHomeStamp({ ...base, fetchImpl }).then(() => null, (err: Error) => err);
      expect(error?.message).toContain("Failed to stamp the home on agent 'agent-a'");
      expect(error?.message, "only an unknown outcome names the recheck command").not.toContain("principal recheck");
      expect(sent()).toBe(1);
    });
  }

  for (const [name, status, body, shown] of [
    ["of several lines", 500, "Error: refused\r\n    at patch (/srv/agent.js:1:1)\n", "Error: refused at patch (/srv/agent.js:1:1)"],
    ["with an escape sequence", 500, "\u001b[31mrefused\u001b[0m\u0007", "[31mrefused[0m"],
    ["with the sent credentials", 403, `no: stub-pass-3660, ops admin:stub-pass-3660, ${authHeader}`, "no: [redacted], [redacted], [redacted]"],
    ["that is very long", 502, "x".repeat(5000), `${"x".repeat(200)}...`],
    ["with an error code", 409, JSON.stringify({ error: "agent_home_stamp_no_instance", message: "no row" }), "agent_home_stamp_no_instance"],
    ["with a blank error", 409, JSON.stringify({ error: " \n", code: "C", message: "unused" }), "C"],
  ] as const) {
    test(`an answer ${name} is one line with the agent and the status`, async () => {
      const { fetchImpl } = refusingFake([() => new Response(body, { status })]);
      const error = await runAgentHomeStamp({ ...base, fetchImpl }).then(() => null, (err: Error) => err);
      expect(error?.message).toBe(`Failed to stamp the home on agent 'agent-a': HTTP ${status}: ${shown}`);
    });
  }

  for (const [name, answer, got] of [
    ["a timeout", (signal: AbortSignal) => new Promise<Response>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }), "no answer (TimeoutError)"],
    ["a connection reset", () => { throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }); }, "no answer (ECONNRESET)"],
    ["a refusal that breaks off", () => new Response(new ReadableStream({
      start(c) { c.error(new TypeError("terminated", { cause: { code: "ECONNRESET" } })); },
    }), { status: 503 }), "an incomplete HTTP 503 answer (ECONNRESET)"],
    ["a success that breaks off", () => new Response(new ReadableStream({
      start(c) { c.error(new TypeError("terminated", { cause: { code: "ECONNRESET" } })); },
    }), { status: 200 }), "an incomplete HTTP 200 answer (ECONNRESET)"],
    ["a success that is not JSON", () => new Response("not json", { status: 200 }), "an HTTP 200 answer that is not JSON"],
  ] as const) {
    test(`${name} names the agent, the unknown outcome and the recheck command`, async () => {
      const { fetchImpl, sent } = refusingFake([answer]);
      const error = await runAgentHomeStamp({ ...base, fetchImpl, timeoutMs: 20 }).then(() => null, (err: Error) => err);
      expect(error?.message.split("\n")).toEqual([
        `The home stamp for agent 'agent-a' was not confirmed: ${got}, so its outcome is not known.`,
        "Run this first, then the stamp again (a stamp changes only an agent that has no home):",
        "env -u FLAIR_URL flair principal recheck --ops-port 19999 --admin-user 'ops admin' --admin-pass-file '<path>' -- agent-a",
      ]);
      expect(sent()).toBe(1);
    });
  }

  test("503 write_outcome_unknown is sent once and names the recheck command on its own line", async () => {
    const { fetchImpl, sent } = refusingFake([() => jsonResponse({ error: "write_outcome_unknown" }, 503)]);
    const error = await runAgentHomeStamp({ ...base, fetchImpl }).then(() => null, (err: Error) => err);
    expect(sent()).toBe(1);
    expect(error?.message.split("\n")).toEqual([
      "Failed to stamp the home on agent 'agent-a': HTTP 503: write_outcome_unknown",
      "The outcome of a write to this agent is not known.",
      "Run this first, then the stamp again (a stamp changes only an agent that has no home):",
      "env -u FLAIR_URL flair principal recheck --ops-port 19999 --admin-user 'ops admin' --admin-pass-file '<path>' -- agent-a",
    ]);
  });

  test("no answer after a busy one: the line is about the last request", async () => {
    const { fetchImpl, sent } = refusingFake([
      () => jsonResponse({ error: "agent_busy" }, 503),
      () => { throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }); },
    ]);
    const error = await runAgentHomeStamp({ ...base, fetchImpl }).then(() => null, (err: Error) => err);
    expect(error?.message.split("\n")).toEqual([
      "The home stamp for agent 'agent-a' was not confirmed: no answer (ECONNRESET), so its outcome is not known.",
      "Run this first, then the stamp again (a stamp changes only an agent that has no home):",
      "env -u FLAIR_URL flair principal recheck --ops-port 19999 --admin-user 'ops admin' --admin-pass-file '<path>' -- agent-a",
    ]);
    expect(sent()).toBe(2);
  });

  test("a 404 whose text breaks off is reported vanished, and the next agent is stamped", async () => {
    // A real socket: the server sends the 404's headers and a part of its text, then ends the connection.
    const patched: string[] = [];
    const stored = new Map<string, string | undefined>([["agent-a", undefined], ["agent-b", undefined]]);
    const server = createServer((req, res) => {
      const id = req.url?.split("/").at(-1) ?? "";
      patched.push(id);
      if (id === "agent-a") {
        res.writeHead(404, { "Content-Type": "application/json", "Content-Length": "500" });
        res.write('{"error":"agent_home', () => setTimeout(() => res.destroy(), 20));
        return;
      }
      stored.set(id, "inst-local");
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ id, stamped: true }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const httpUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const row = (id: string) => ({ id, ...(stored.get(id) ? { originatorInstanceId: stored.get(id) } : {}) });
      const fetchImpl = (async (url: any, opts: any) => {
        if (opts.method === "PATCH") return fetch(url, opts);
        const body = JSON.parse(String(opts.body));
        if (body.operation === "search_by_value") return jsonResponse([...stored.keys()].map(row));
        if (body.operation === "search_by_id") return jsonResponse(body.ids.filter((id: string) => stored.has(id)).map(row));
        throw new Error(`unexpected operation ${body.operation}`);
      }) as unknown as typeof fetch;
      const result = await runAgentHomeStamp({ ...base, httpUrl, fetchImpl });
      expect(patched).toEqual(["agent-a", "agent-b"]);
      expect(result.vanished).toEqual(["agent-a"]);
      expect(result.stamped).toEqual(["agent-b"]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("a 404 on a repeat is reported vanished, and its text is cancelled unread, also when that fails", async () => {
    const seen: string[] = [];
    const gone = new Response(new ReadableStream({
      pull() { seen.push("read"); },
      cancel() { seen.push("cancelled"); throw new Error("cancel failed"); },
    }, { highWaterMark: 0 }), { status: 404 });
    const { fetchImpl, sent } = refusingFake([
      () => jsonResponse({ error: "stored_row_changed" }, 409),
      () => gone,
    ]);
    const result = await runAgentHomeStamp({ ...base, fetchImpl });
    expect(sent()).toBe(2);
    expect(result.vanished).toEqual(["agent-a"]);
    expect(seen).toEqual(["cancelled"]);
    expect(result.stamped).toEqual([]);
  });
});
