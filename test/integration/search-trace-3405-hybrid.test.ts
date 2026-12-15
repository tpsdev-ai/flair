/**
 * flair#3405 slice 1 — hybrid tracing against a real Harper.
 *
 * One case: a non-admin agent's hybrid search with a supplied query embedding
 * records the vector, BM25 and fused legs, and each recorded id carries the
 * updatedAt the row has in the table. Retrieval is hybrid (the default); the
 * query embedding is supplied, so this file never asks the provider for one.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import nacl from "tweetnacl";
import {
  HARPER_START_BUDGET_MS,
  HARPER_STOP_BUDGET_MS,
  startHarper,
  stopHarper,
  type HarperInstance,
} from "../helpers/harper-lifecycle";

const REPO_ROOT = process.cwd();
const FIXTURE = join(REPO_ROOT, "test", "fixtures", "inproc-app");
const TRACE_DIR = "search-trace";
const MARKER = "search-trace.on";

// The bare form of the current embedding space's stamp (the guard accepts both
// the engine-qualified and the bare form).
const MODEL_STAMP = "nomic-embed-text-v1.5-Q4_K_M+searchprefix";
const QEMB = [1, ...Array(767).fill(0)];
const sfx = Date.now().toString(36);
const TOKEN = `zqxwhybrid${sfx}`;
const AGENT_ID = `hybrid-reader-${sfx}`;

const keys = nacl.sign.keyPair();
const PUBLIC_KEY = Buffer.from(keys.publicKey).toString("base64");

let harper: HarperInstance;
let appDir: string;

function agentHeader(method: string, urlPath: string): string {
  const ts = Date.now().toString();
  const nonce = randomUUID();
  const payload = `${AGENT_ID}:${ts}:${nonce}:${method}:${urlPath}`;
  const sig = nacl.sign.detached(new TextEncoder().encode(payload), keys.secretKey);
  return `TPS-Ed25519 ${AGENT_ID}:${ts}:${nonce}:${Buffer.from(sig).toString("base64")}`;
}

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

async function signedPost(body: Record<string, unknown>): Promise<{ status: number; value: any }> {
  const urlPath = "/SemanticSearch";
  const res = await fetch(`${harper.httpURL}${urlPath}`, {
    method: "POST",
    headers: { Authorization: agentHeader("POST", urlPath), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, value: text ? JSON.parse(text) : null };
}

async function ops(operation: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`),
    },
    body: JSON.stringify(operation),
  });
  return res.json();
}

function traceDir(): string {
  return join(harper.installDir, TRACE_DIR);
}

function lineFiles(): string[] {
  try {
    return readdirSync(traceDir()).filter((f) => f.endsWith(".jsonl") && !f.endsWith(".query.jsonl"));
  } catch {
    return [];
  }
}

function realLines(): any[] {
  const out: any[] = [];
  for (const file of lineFiles()) {
    let text = "";
    try { text = readFileSync(join(traceDir(), file), "utf8"); } catch { continue; }
    for (const raw of text.split("\n")) {
      if (raw.trim() === "") continue;
      const line = JSON.parse(raw);
      if (line.kind === undefined) out.push(line);
    }
  }
  return out;
}

async function waitForLine(before: Set<string>, timeoutMs = 15_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const line = realLines().find((l) => !before.has(l.qh));
    if (line) return line;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("no trace line was written");
}

beforeAll(async () => {
  appDir = await mkdtemp(join(tmpdir(), "flair-inproc-hybrid-trace-"));
  await cp(FIXTURE, appDir, { recursive: true });
  await mkdir(join(appDir, "node_modules", "@tpsdev-ai"), { recursive: true });
  await symlink(REPO_ROOT, join(appDir, "node_modules", "@tpsdev-ai", "flair"), "dir");
  harper = await startHarper({
    cwd: appDir,
    harperBinDir: REPO_ROOT,
    serverEnv: { FLAIR_SEARCH_TRACE: "1" },
  });

  await fleet("register", { id: AGENT_ID, publicKey: PUBLIC_KEY });

  const rows = Array.from({ length: 6 }, (_, i) => ({
    id: `hybrid-${i}`,
    agentId: AGENT_ID,
    content: `${TOKEN} launch memo ${i}`,
    tags: ["keep"],
    durability: "standard",
    visibility: "shared",
    createdAt: `2026-06-0${i + 1}T00:00:00.000Z`,
    updatedAt: `2026-06-0${i + 1}T00:00:00.000Z`,
    embedding: QEMB,
    embeddingModel: MODEL_STAMP,
  }));
  const insert = await fetch(harper.opsURL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`),
    },
    body: JSON.stringify({ operation: "insert", database: "flair", table: "Memory", records: rows }),
  });
  expect(insert.status, await insert.text()).toBe(200);
}, HARPER_START_BUDGET_MS);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  if (appDir) await rm(appDir, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

describe("flair#3405 — hybrid tracing on a real Harper", () => {
  test("the vector, BM25 and fused legs carry the stored updatedAt", async () => {
    // Warm up until the space guard is uniform and the vector leg serves rows;
    // the marker is absent, so none of this is traced.
    let warm: any = null;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const res = await signedPost({ q: TOKEN, queryEmbedding: QEMB, limit: 5, includeLegs: true });
      if (res.status === 200 && (res.value?.legs?.hnsw ?? []).length > 0) {
        warm = res;
        break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(warm, "the vector leg never served the seeded rows").not.toBeNull();

    writeFileSync(join(harper.installDir, MARKER), "");
    const before = new Set(realLines().map((l) => l.qh));
    const res = await signedPost({ q: TOKEN, queryEmbedding: QEMB, limit: 3, includeLegs: true });
    expect(res.status).toBe(200);

    const line = await waitForLine(before);
    expect(line.retrievalMode).toBe("hybrid");
    // The traced request itself served all three legs, un-guarded.
    expect(line.legs.vector.length).toBeGreaterThan(0);
    expect(line.legs.bm25.length).toBeGreaterThan(0);
    expect(line.legs.fused.length).toBeGreaterThan(0);
    expect(line.guarded).toBe(false);
    expect(line.legs.vector.map((e: any) => e.id)).toEqual(res.value.legs.hnsw);
    expect(line.legs.bm25.map((e: any) => e.id)).toEqual(res.value.legs.bm25);
    expect(line.legs.fused.map((e: any) => e.id)).toEqual(res.value.legs.fused);
    expect(res.value.results).toHaveLength(3);
    expect(line.returned).toEqual((res.value.results ?? []).map((r: any) => r.id));

    const rows = await ops({ operation: "sql", sql: "SELECT id, updatedAt FROM flair.Memory" });
    const stored = new Map<string, string>((rows ?? []).map((r: any) => [r.id, r.updatedAt]));
    for (const entry of [...line.legs.vector, ...line.legs.bm25, ...line.legs.fused]) {
      expect(typeof entry.updatedAt).toBe("string");
      expect(entry.updatedAt).toBe(stored.get(entry.id));
    }

    // Remove the marker; afterAll tears down this scratch instance.
    rmSync(join(harper.installDir, MARKER), { force: true });
  }, 120_000);
});
