import { expect, test } from "bun:test";
import { startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";

test("local startHarper returns with the Flair tables and HealthDetail route ready", async () => {
  if (process.env.HARPER_HTTP_URL) throw new Error("readiness test requires a local Harper spawn");
  let harper: HarperInstance | undefined;
  try {
    harper = await startHarper();
    const headers = { Authorization: `Basic ${btoa("admin:test123")}`, "Content-Type": "application/json" };
    const schema = await fetch(harper.opsURL, { method: "POST", headers,
      body: JSON.stringify({ operation: "describe_database", database: "flair" }), signal: AbortSignal.timeout(2000) });
    const text = await schema.text();
    expect(schema.status, text).toBe(200);
    expect(Object.keys(JSON.parse(text))).toEqual(expect.arrayContaining(["Memory", "Agent", "Relationship"]));
    const health = await fetch(`${harper.httpURL}/HealthDetail`, { headers, signal: AbortSignal.timeout(2000) });
    const body = await health.text();
    expect(health.status, body).toBe(200);
    expect(JSON.parse(body).ok).toBe(true);
  } finally {
    if (harper) await stopHarper(harper);
  }
}, 150_000);
