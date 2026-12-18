/**
 * mcp-attribute-caller-id-3435.test.ts — flair#3435 item 2, real Harper.
 *
 * The /mcp tools read with the CALLER's id and then PUT the row the read
 * returned. Over REST, `m-1.meta` addresses an attribute of row `m-1`, and
 * `memory_update`'s default path refuses such a caller id the same way. This
 * drives the REAL
 * `TOOLS.memory_update.impl` through the inproc-app fixture against a real
 * Harper: the attribute-suffixed caller id is refused, `m-1` is unchanged, and a plain
 * id still updates.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, mkdir, cp, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHarper, stopHarper, type HarperInstance, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";

const REPO_ROOT = process.cwd();
const FIXTURE = join(REPO_ROOT, "test", "fixtures", "inproc-app");

let harper: HarperInstance;
let appDir: string;

const sfx = Date.now().toString(36);
const AGENT = `mcpattr-${sfx}`;

async function fleet(op: string, body: Record<string, unknown> = {}): Promise<any> {
  const res = await fetch(`${harper.httpURL}/AgentFleet/`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`),
    },
    body: JSON.stringify({ op, ...body }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`AgentFleet ${op} → HTTP ${res.status}: ${text.slice(0, 400)}`);
  return JSON.parse(text);
}

async function tool(name: string, args: Record<string, unknown>): Promise<any> {
  const res = await fleet("mcpTool", { agentId: AGENT, tool: name, args, isAdmin: false });
  expect(res.ok, `mcpTool ${name} failed: ${JSON.stringify(res).slice(0, 500)}`).toBe(true);
  return res.value;
}

async function ops(body: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`),
    },
    body: JSON.stringify({ database: "flair", ...body }),
  });
  const text = await res.text();
  expect(res.status, JSON.stringify(body)).toBe(200);
  return text ? JSON.parse(text) : undefined;
}

async function row(id: string): Promise<any> {
  const rows = await ops({
    operation: "search_by_value", table: "Memory", search_attribute: "id",
    search_value: id, get_attributes: ["*"],
  });
  return Array.isArray(rows) ? rows[0] : rows;
}

beforeAll(async () => {
  appDir = await mkdtemp(join(tmpdir(), "flair-inproc-mcpattr-"));
  await cp(FIXTURE, appDir, { recursive: true });
  await mkdir(join(appDir, "node_modules", "@tpsdev-ai"), { recursive: true });
  await symlink(REPO_ROOT, join(appDir, "node_modules", "@tpsdev-ai", "flair"), "dir");
  harper = await startHarper({ cwd: appDir, harperBinDir: REPO_ROOT });
  await fleet("register", { id: AGENT });
  for (const id of ["m-1", "m-2"]) {
    await ops({
      operation: "insert", table: "Memory",
      records: [{
        id, agentId: AGENT, content: `seeded row ${id} long enough for the memory gate`,
        durability: "standard", visibility: "private",
        createdAt: new Date().toISOString(), validFrom: new Date().toISOString(),
      }],
    });
  }
}, 240_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  if (appDir) await rm(appDir, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
}, HARPER_STOP_BUDGET_MS);

describe("flair#3435 — memory_update refuses an ambiguous caller id before the read (real Harper)", () => {
  test("id `m-1.meta` is refused and m-1 is unchanged", async () => {
    const before = await row("m-1");
    const result: any = await tool("memory_update", { id: "m-1.meta", content: "changed by the ambiguous caller id" });
    expect(result?.error).toBe("memory_id_attribute_suffix");
    expect(await row("m-1")).toEqual(before);
    expect(await row("m-1.meta")).toBeUndefined();
  }, 60_000);

  test("a plain id still updates (control)", async () => {
    const result: any = await tool("memory_update", { id: "m-2", content: "changed through a plain caller id" });
    expect(result?.error).toBeUndefined();
    expect((await row("m-2"))?.content).toBe("changed through a plain caller id");
  }, 60_000);
});
