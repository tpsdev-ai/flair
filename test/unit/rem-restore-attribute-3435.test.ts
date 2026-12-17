/**
 * rem-restore-attribute-3435.test.ts — flair#3435 item 5.
 *
 * `flair rem restore --apply` preflights the live Memory ids it would delete
 * and the incoming rows it would write with the attribute-address predicate,
 * before the first delete: one refused entry sends no mutating request.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createSnapshot } from "../../src/rem/snapshot.ts";
import { applySnapshot } from "../../src/rem/restore.ts";

const AGENT = "agent-a";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), "flair-3435-rem-"));
  dirs.push(dir);
  return dir;
}

interface Call { method: string; path: string }

async function snapshotWith(memories: Array<Record<string, unknown>>, root: string): Promise<string> {
  const snapshot = await createSnapshot({
    agentId: AGENT,
    flairVersion: "0.0.0-test",
    memories,
    soul: { id: `soul-${AGENT}`, agentId: AGENT, instructions: "be helpful" },
    pendingCandidateCount: null,
    rootOverride: join(root, "snapshots"),
    nowOverride: new Date(),
  });
  return snapshot.path;
}

function run(snapshotPath: string, root: string, liveMemories: Array<Record<string, unknown>>) {
  const calls: Call[] = [];
  const apiCall = async (method: string, path: string): Promise<any> => {
    calls.push({ method, path });
    if (method === "GET" && path.startsWith("/Memory?")) return liveMemories;
    if (method === "GET" && path.startsWith("/Soul?")) {
      return [{ id: `soul-${AGENT}`, agentId: AGENT, instructions: "live", value: "live" }];
    }
    if (method === "GET" && path.startsWith("/AdminMemoryCandidates/")) return { candidates: [], hasMore: false };
    throw new Error(`unexpected ${method} ${path}`);
  };
  return { calls, apiCall };
}

describe("flair#3435 — rem restore preflights before the first delete", () => {
  test("a live Memory id that addresses an attribute sends no delete", async () => {
    const root = home();
    const path = await snapshotWith([{ id: "keep-a", agentId: AGENT, content: "restored" }], root);
    const { calls, apiCall } = run(path, root, [
      { id: "live-plain", agentId: AGENT, content: "x" },
      { id: "live-bad.meta", agentId: AGENT, content: "y" },
    ]);
    const result = await applySnapshot({
      agentId: AGENT, snapshotPath: path, flairVersion: "0.0.0-test", apiCall,
      tmpRootOverride: root, preRestoreSnapshotRoot: join(root, "pre"),
    });
    expect(result.status).toBe("failed");
    expect(result.errors.join(" ")).toContain("memory-attribute-preflight");
    expect(calls.filter((call) => call.method !== "GET")).toEqual([]);
    expect(result.deleted).toEqual({ memories: 0, souls: 0, candidates: 0 });
  }, 60_000);

  test("an incoming row whose supersedes reference addresses an attribute sends no delete either", async () => {
    const root = home();
    const path = await snapshotWith([
      { id: "keep-a", agentId: AGENT, content: "restored" },
      { id: "keep-b", agentId: AGENT, content: "restored too", supersedes: "keep-a.meta" },
    ], root);
    const { calls, apiCall } = run(path, root, [{ id: "live-plain", agentId: AGENT, content: "x" }]);
    const result = await applySnapshot({
      agentId: AGENT, snapshotPath: path, flairVersion: "0.0.0-test", apiCall,
      tmpRootOverride: root, preRestoreSnapshotRoot: join(root, "pre"),
    });
    expect(result.status).toBe("failed");
    expect(calls.filter((call) => call.method !== "GET")).toEqual([]);
  }, 60_000);

  test("a snapshot row whose id addresses an attribute sends no delete", async () => {
    const root = home();
    const path = await snapshotWith([
      { id: "keep-a", agentId: AGENT, content: "restored" },
      { id: "keep-b.meta", agentId: AGENT, content: "restored too" },
    ], root);
    const { calls, apiCall } = run(path, root, [{ id: "live-plain", agentId: AGENT, content: "x" }]);
    const result = await applySnapshot({
      agentId: AGENT, snapshotPath: path, flairVersion: "0.0.0-test", apiCall,
      tmpRootOverride: root, preRestoreSnapshotRoot: join(root, "pre"),
    });
    expect(result.status).toBe("failed");
    expect(result.errors.join(" ")).toContain("memory-attribute-preflight");
    expect(calls.filter((call) => call.method !== "GET")).toEqual([]);
  }, 60_000);

  test("a live row whose supersedes reference addresses an attribute sends no delete", async () => {
    const root = home();
    const path = await snapshotWith([{ id: "keep-a", agentId: AGENT, content: "restored" }], root);
    const { calls, apiCall } = run(path, root, [
      { id: "live-plain", agentId: AGENT, content: "x" },
      { id: "live-successor", agentId: AGENT, content: "y", supersedes: "live-plain.meta" },
    ]);
    const result = await applySnapshot({
      agentId: AGENT, snapshotPath: path, flairVersion: "0.0.0-test", apiCall,
      tmpRootOverride: root, preRestoreSnapshotRoot: join(root, "pre"),
    });
    expect(result.status).toBe("failed");
    expect(result.errors.join(" ")).toContain("memory-attribute-preflight");
    expect(calls.filter((call) => call.method !== "GET")).toEqual([]);
  }, 60_000);

  test("plain live and incoming rows pass admission and the restore proceeds", async () => {
    const root = home();
    const path = await snapshotWith([{ id: "keep-a", agentId: AGENT, content: "restored" }], root);
    const { calls, apiCall } = run(path, root, [{ id: "live-plain", agentId: AGENT, content: "x" }]);
    const result = await applySnapshot({
      agentId: AGENT, snapshotPath: path, flairVersion: "0.0.0-test", apiCall,
      tmpRootOverride: root, preRestoreSnapshotRoot: join(root, "pre"),
    });
    expect(result.errors.join(" ")).not.toContain("memory-attribute-preflight");
    expect(calls.some((call) => call.method === "DELETE")).toBe(true);
  }, 60_000);
});
