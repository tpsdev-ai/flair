/**
 * guarded-instance-fetch-real-harper-3232.test.ts — flair#3232 slice 1a,
 * against a REAL Harper.
 *
 * The listener proof (src/lib/instance-listener-proof.ts) and the guarded
 * fetch (src/lib/guarded-instance-fetch.ts) run with the real OS readers
 * (lsof and ps on macOS, /proc on Linux) against the HTTP and ops listeners of
 * a Harper that startHarper() runs. Each endpoint is written as the loopback
 * address of the family its listener reports, and then as the other family's.
 *
 * Build prerequisite: dist/resources/*.js (`bun run build`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createGuardedInstanceFetch, decideCredentialDestination, InstanceGuardRefusal } from "../../src/lib/guarded-instance-fetch";
import { proveInstanceListeners } from "../../src/lib/instance-listener-proof";
import { readTcpListenerSockets } from "../../src/lib/listener-table";
import { startHarper, stopHarper, type HarperInstance, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";

let harper: HarperInstance;
let httpPort = 0;
let opsPort = 0;

/** Refuse to talk to anything but this test's own ephemeral instance. */
function assertOwnInstance(h: HarperInstance): void {
  for (const url of [h.httpURL, h.opsURL]) {
    const u = new URL(url);
    if (u.hostname !== "127.0.0.1" || u.port === "9925" || u.port === "9926") throw new Error(`refusing to run against ${url}: not this test's own Harper`);
  }
  if (!h.process?.pid) throw new Error(`refusing to run: ${h.httpURL} is not an instance this test started`);
}

const LOOPBACK = { 4: "127.0.0.1", 6: "[::1]" } as const;

/** The address family of the socket Harper listens on at `port`, read through the real reader. */
function listenerFamily(port: number): 4 | 6 {
  const read = readTcpListenerSockets([port]);
  if (read.kind !== "sockets") throw new Error(`the listener table could not be read: ${read.reason}`);
  const families = [...new Set(read.sockets.map((s) => s.family))];
  expect(families, JSON.stringify(read.sockets)).toHaveLength(1);
  return families[0];
}

const basicAuth = () => "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`);

beforeAll(async () => {
  if (process.env.HARPER_HTTP_URL) throw new Error("requires an isolated Harper; unset HARPER_HTTP_URL");
  harper = await startHarper();
  assertOwnInstance(harper);
  httpPort = Number(new URL(harper.httpURL).port);
  opsPort = Number(new URL(harper.opsURL).port);
}, 180_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
}, HARPER_STOP_BUDGET_MS);

describe("flair#3232: the listener proof and the guarded fetch against Harper's own listeners", () => {
  test("the real reader names one pid on Harper's HTTP and ops ports: the Harper process this test started", () => {
    const read = readTcpListenerSockets([httpPort, opsPort]);
    if (read.kind !== "sockets") throw new Error(`the listener table could not be read: ${read.reason}`);
    console.log(`[flair#3232] Harper's listeners on ${process.platform}: ${JSON.stringify(read.sockets)}`);
    expect([...new Set(read.sockets.map((s) => s.pid))]).toEqual([harper.process!.pid!]);
    expect([...new Set(read.sockets.map((s) => s.port))].sort((a, b) => a - b)).toEqual([httpPort, opsPort].sort((a, b) => a - b));
  });

  test("written in each listener's own family, the endpoints are proven and credentialed sends reach Harper", async () => {
    const destination = {
      httpUrl: `http://${LOOPBACK[listenerFamily(httpPort)]}:${httpPort}`,
      opsUrl: `http://${LOOPBACK[listenerFamily(opsPort)]}:${opsPort}`,
    };
    const decision = decideCredentialDestination("FLAIR_ADMIN_PASS", destination);
    if (decision.kind !== "prove-local") throw new Error(`expected a loopback decision, got ${JSON.stringify(decision)}`);
    const proof = proveInstanceListeners(decision.http, decision.ops);
    expect(proof.kind, JSON.stringify(proof)).toBe("proven");
    expect(proof.kind === "proven" && proof.pid).toBe(harper.process!.pid!);

    const send = createGuardedInstanceFetch("FLAIR_ADMIN_PASS", destination, { env: {} });
    const ops = await send(destination.opsUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: basicAuth() },
      body: JSON.stringify({ operation: "user_info" }),
      signal: AbortSignal.timeout(30_000),
    });
    expect(ops.status).toBe(200);
    expect(((await ops.json()) as { username?: string }).username).toBe(harper.admin.username);
    const health = await send(`${destination.httpUrl}/Health`, { headers: { Authorization: basicAuth() }, signal: AbortSignal.timeout(30_000) });
    expect(health.status).toBe(200);
  }, 60_000);

  test("an endpoint written in the other family than its listener's is refused before any request", async () => {
    for (const label of ["HTTP", "ops"] as const) {
      const port = label === "HTTP" ? httpPort : opsPort;
      const other = listenerFamily(port) === 4 ? 6 : 4;
      const destination = {
        httpUrl: `http://${LOOPBACK[label === "HTTP" ? other : listenerFamily(httpPort)]}:${httpPort}`,
        opsUrl: `http://${LOOPBACK[label === "ops" ? other : listenerFamily(opsPort)]}:${opsPort}`,
      };
      const calls: string[] = [];
      const fetchImpl = (async (url: string) => {
        calls.push(url);
        return new Response("{}");
      }) as unknown as typeof fetch;
      const send = createGuardedInstanceFetch("FLAIR_ADMIN_PASS", destination, { fetchImpl, env: {} });
      let refusal: unknown;
      try {
        await send(`${destination.httpUrl}/Health`, { headers: { Authorization: basicAuth() } });
      } catch (err) {
        refusal = err;
      }
      expect(refusal).toBeInstanceOf(InstanceGuardRefusal);
      const address = other === 4 ? "127.0.0.1" : "::1";
      expect((refusal as InstanceGuardRefusal).state).toContain(`not to ${address} or the IPv${other} wildcard`);
      expect(calls).toEqual([]);
    }
  }, 60_000);
});
