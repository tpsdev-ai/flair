import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";

test("a plain node process taking HTTP causes a logged retry or a named bind failure", async () => {
  if (process.env.HARPER_HTTP_URL) throw new Error("HTTP bind test requires a local Harper spawn");
  const root = mkdtempSync(join(tmpdir(), "flair-bind-3310-"));
  const messages: string[] = [];
  const retryTimes: number[] = [];
  const originalLog = console.log;
  console.log = (...args) => {
    const text = args.join(" ");
    messages.push(text);
    if (text.includes("port collision") && text.includes("retrying with fresh ports")) retryTimes.push(Date.now());
    originalLog(...args);
  };
  let harper: HarperInstance | undefined;
  let failure: Error | undefined;
  const budgetMs = 20_000;
  try {
    const preload = resolve(import.meta.dir, "../fixtures/harper-http-squatter-3310.cjs");
    try {
      harper = await startHarper({ readinessTimeoutMs: budgetMs, serverEnv: {
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require=${preload}`.trim(),
        FLAIR_TEST_HTTP_SQUAT_DIR: root,
      } });
    } catch (err) { failure = err as Error; }
    const finishedAt = Date.now();
    const marker = join(root, "ready.json");
    expect(existsSync(marker), failure?.message).toBe(true);
    const squatter = JSON.parse(readFileSync(marker, "utf8")) as { port: number; pid: number; boundAt: number };
    expect((retryTimes[0] ?? finishedAt) - squatter.boundAt).toBeLessThan(budgetMs);
    const retries = messages.filter(message => message.includes("port collision") && message.includes("retrying with fresh ports"));
    if (harper) {
      expect(Number(new URL(harper.httpURL).port)).not.toBe(squatter.port);
      expect(retries.length).toBeGreaterThan(0);
      const response = await fetch(`${harper.httpURL}/HealthDetail`, {
        headers: { Authorization: `Basic ${btoa("admin:test123")}` }, signal: AbortSignal.timeout(2000),
      });
      expect(response.status).toBe(200);
      expect((await response.json()).ok).toBe(true);
    } else {
      expect(failure?.message).toMatch(new RegExp(`lost HTTP bind on port ${squatter.port}.*pid ${squatter.pid}`));
    }
    if (process.platform === "darwin") {
      expect([...retries, failure?.message ?? ""].join("\n"))
        .toMatch(new RegExp(`lost HTTP bind on port ${squatter.port}.*pid ${squatter.pid}`));
    }
  } finally {
    console.log = originalLog;
    try { if (harper) await stopHarper(harper); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
}, 180_000);

test("a Harper whose operations port is taken is started again on fresh ports", async () => {
  if (process.env.HARPER_HTTP_URL) throw new Error("operations bind test requires a local Harper spawn");
  const root = mkdtempSync(join(tmpdir(), "flair-bind-ops-"));
  const messages: string[] = [];
  const originalLog = console.log;
  console.log = (...args) => { messages.push(args.join(" ")); originalLog(...args); };
  let harper: HarperInstance | undefined;
  try {
    const preload = resolve(import.meta.dir, "../fixtures/harper-http-squatter-3310.cjs");
    harper = await startHarper({ readinessTimeoutMs: 20_000, serverEnv: {
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require=${preload}`.trim(),
      FLAIR_TEST_HTTP_SQUAT_DIR: root,
      FLAIR_TEST_SQUAT_VAR: "OPERATIONSAPI_NETWORK_PORT",
    } });
    const { port } = JSON.parse(readFileSync(join(root, "ready.json"), "utf8")) as { port: number };
    const retries = messages.filter(message => message.includes("retrying with fresh ports"));
    expect(retries[0]).toContain("Failed to bind ");
    expect(retries[0]).toContain(` to port 127.0.0.1:${port}: address already in use by another process`);
    expect(Number(new URL(harper.opsURL).port)).not.toBe(port);
    const response = await fetch(`${harper.httpURL}/HealthDetail`, {
      headers: { Authorization: `Basic ${btoa("admin:test123")}` }, signal: AbortSignal.timeout(2000),
    });
    expect((await response.json()).ok).toBe(true);
  } finally {
    console.log = originalLog;
    try { if (harper) await stopHarper(harper); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
}, 180_000);
