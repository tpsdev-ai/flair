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
 * The first instance binds its ops listener to the wildcard (`::`). A wildcard
 * listener counts only on Linux, so there that instance is proven unchanged; on
 * every other platform (macOS included) it is refused with the remedy to bind
 * the ops listener to the endpoint's exact address, and the proven-send case
 * runs against a second instance whose ops listener is bound to 127.0.0.1.
 *
 * Build prerequisite: dist/resources/*.js (`bun run build`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createGuardedInstanceFetch, decideCredentialDestination, InstanceGuardRefusal } from "../../src/lib/guarded-instance-fetch";
import { proveInstanceListeners } from "../../src/lib/instance-listener-proof";
import { readTcpListenerSockets } from "../../src/lib/listener-table";
import { startHarper, stopHarpers, type HarperInstance, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";

const LINUX = process.platform === "linux";

/** HTTP on 127.0.0.1, ops on the wildcard (`opsBindHost: "all-interfaces"`). */
let harper: HarperInstance;
let httpPort = 0;
let opsPort = 0;
/** Not Linux only: an instance whose ops listener is bound to 127.0.0.1 exactly. */
let exact: HarperInstance | undefined;

/** Refuse to talk to anything but this test's own ephemeral instance. */
function assertOwnInstance(h: HarperInstance): void {
  for (const url of [h.httpURL, h.opsURL]) {
    const u = new URL(url);
    if (u.hostname !== "127.0.0.1" || u.port === "9925" || u.port === "9926") throw new Error(`refusing to run against ${url}: not this test's own Harper`);
  }
  if (!h.process?.pid) throw new Error(`refusing to run: ${h.httpURL} is not an instance this test started`);
}

const LOOPBACK = { 4: "127.0.0.1", 6: "[::1]" } as const;

/** The addresses the real reader reports for `port`'s listeners. */
function listenerAddresses(port: number): string[] {
  return listenerSockets(port).map((s) => s.address).filter((a, i, all) => all.indexOf(a) === i);
}

/** The address and family of each listening socket on `port`, from the real reader. */
function listenerSockets(port: number): Array<{ address: string; family: 4 | 6 }> {
  const read = readTcpListenerSockets([port]);
  if (read.kind !== "sockets") throw new Error(`the listener table could not be read: ${read.reason}`);
  return read.sockets.map((s) => ({ address: s.address, family: s.family }));
}

/** The family's wildcard `port`'s listener is bound to (`::` or `0.0.0.0`), or null. */
function wildcardAddress(port: number): string | null {
  const addresses = listenerAddresses(port);
  if (addresses.includes("::")) return "::";
  if (addresses.includes("0.0.0.0")) return "0.0.0.0";
  return null;
}

/** The address family of the socket Harper listens on at `port`, read through the real reader. */
function listenerFamily(port: number): 4 | 6 {
  const read = readTcpListenerSockets([port]);
  if (read.kind !== "sockets") throw new Error(`the listener table could not be read: ${read.reason}`);
  const families = [...new Set(read.sockets.map((s) => s.family))];
  expect(families, JSON.stringify(read.sockets)).toHaveLength(1);
  return families[0];
}

const basicAuth = (h: HarperInstance = harper) => "Basic " + btoa(`${h.admin.username}:${h.admin.password}`);

const portsOf = (h: HarperInstance) => ({ http: Number(new URL(h.httpURL).port), ops: Number(new URL(h.opsURL).port) });

beforeAll(async () => {
  if (process.env.HARPER_HTTP_URL) throw new Error("requires an isolated Harper; unset HARPER_HTTP_URL");
  harper = await startHarper({ opsBindHost: "all-interfaces" });
  assertOwnInstance(harper);
  ({ http: httpPort, ops: opsPort } = portsOf(harper));
  if (!LINUX) {
    exact = await startHarper({ opsBindHost: "127.0.0.1" });
    assertOwnInstance(exact);
  }
}, LINUX ? 180_000 : 360_000);

afterAll(async () => {
  await stopHarpers([harper, exact]);
}, HARPER_STOP_BUDGET_MS);

/** Prove `h`'s endpoints, each written in its listener's own family, and send credentialed requests to both. */
async function expectProvenSends(h: HarperInstance): Promise<void> {
  const ports = portsOf(h);
  const destination = {
    httpUrl: `http://${LOOPBACK[listenerFamily(ports.http)]}:${ports.http}`,
    opsUrl: `http://${LOOPBACK[listenerFamily(ports.ops)]}:${ports.ops}`,
  };
  const decision = decideCredentialDestination("FLAIR_ADMIN_PASS", destination);
  if (decision.kind !== "prove-local") throw new Error(`expected a loopback decision, got ${JSON.stringify(decision)}`);
  const proof = proveInstanceListeners(decision.http, decision.ops);
  expect(proof.kind, JSON.stringify(proof)).toBe("proven");
  expect(proof.kind === "proven" && proof.pid).toBe(h.process!.pid!);

  const send = createGuardedInstanceFetch("FLAIR_ADMIN_PASS", destination, { env: {} });
  const ops = await send(destination.opsUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basicAuth(h) },
    body: JSON.stringify({ operation: "user_info" }),
    signal: AbortSignal.timeout(30_000),
  });
  expect(ops.status).toBe(200);
  expect(((await ops.json()) as { username?: string }).username).toBe(h.admin.username);
  const health = await send(`${destination.httpUrl}/Health`, { headers: { Authorization: basicAuth(h) }, signal: AbortSignal.timeout(30_000) });
  expect(health.status).toBe(200);
}

describe("flair#3232: the listener proof and the guarded fetch against Harper's own listeners", () => {
  test("the real reader names one pid on Harper's HTTP and ops ports: the Harper process this test started", () => {
    const read = readTcpListenerSockets([httpPort, opsPort]);
    if (read.kind !== "sockets") throw new Error(`the listener table could not be read: ${read.reason}`);
    console.log(`[flair#3232] Harper's listeners on ${process.platform}: ${JSON.stringify(read.sockets)}`);
    expect([...new Set(read.sockets.map((s) => s.pid))]).toEqual([harper.process!.pid!]);
    expect([...new Set(read.sockets.map((s) => s.port))].sort((a, b) => a - b)).toEqual([httpPort, opsPort].sort((a, b) => a - b));
  });

  test(LINUX
    ? "written in each listener's own family, the endpoints are proven and credentialed sends reach Harper"
    : "with the ops listener bound to 127.0.0.1 exactly, endpoints written in each listener's own family are proven and credentialed sends reach Harper",
  async () => {
    const h = LINUX ? harper : exact!;
    if (!LINUX) {
      const read = readTcpListenerSockets([portsOf(h).ops]);
      if (read.kind !== "sockets") throw new Error(`the listener table could not be read: ${read.reason}`);
      console.log(`[flair#3232] the exact-bind instance's ops listener on ${process.platform}: ${JSON.stringify(read.sockets)}`);
      expect(read.sockets.map((s) => s.address)).toEqual(["127.0.0.1"]);
    }
    await expectProvenSends(h);
  }, 60_000);

  test.skipIf(LINUX)("not Linux: the wildcard ops listener is refused before any request, with the remedy to bind it to the endpoint's exact address", async () => {
    const wildcard = wildcardAddress(opsPort);
    if (wildcard === null) throw new Error(`the ops listener is not a wildcard: ${JSON.stringify(listenerAddresses(opsPort))}`);
    const family = wildcard === "::" ? 6 : 4;
    const address = family === 4 ? "127.0.0.1" : "::1";
    const destination = {
      httpUrl: `http://${LOOPBACK[listenerFamily(httpPort)]}:${httpPort}`,
      opsUrl: `http://${LOOPBACK[family]}:${opsPort}`,
    };
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      return new Response("{}");
    }) as unknown as typeof fetch;
    const send = createGuardedInstanceFetch("FLAIR_ADMIN_PASS", destination, { fetchImpl, env: {} });
    let refusal: unknown;
    try {
      await send(destination.opsUrl, { method: "POST", headers: { Authorization: basicAuth() }, body: "{}" });
    } catch (err) {
      refusal = err;
    }
    expect(refusal).toBeInstanceOf(InstanceGuardRefusal);
    const r = refusal as InstanceGuardRefusal;
    expect(r.actor).toBe(`process ${harper.process!.pid!}, listening on ops port ${opsPort}`);
    expect(r.state).toBe(
      `is bound to the IPv${family} wildcard (${wildcard}); on this platform (${process.platform}) only a listener bound to ${address} exactly is accepted, ` +
      `and this command connects to ${address} (IPv${family})`);
    expect(r.remedy).toBe(
      `Bind that instance's ops listener to ${address} and restart it, then point this command at ${address}.`);
    expect(calls).toEqual([]);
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
      const onPort = listenerSockets(port);
      const listenerSide = other === 4 ? 6 : 4;
      const listenerWildcard = other === 4 ? "::" : "0.0.0.0";
      const endpointWildcard = other === 4 ? "0.0.0.0" : "::";
      if (onPort.every((s) => s.family === listenerSide && s.address === listenerWildcard)) {
        expect((refusal as InstanceGuardRefusal).state).toBe(
          `is bound to the IPv${listenerSide} wildcard (${listenerWildcard}); this command connects to ${address} over IPv${other}, ` +
          `and the IPv${listenerSide} wildcard is not accepted for it`);
        expect((refusal as InstanceGuardRefusal).remedy).toBe(label === "ops"
          ? `Bind that instance's ops listener to ${address} and restart it, then point this command at ${address}.`
          : `Bind Harper's HTTP listener to ${address} and point this command at ${address}, then re-run it.`);
      } else if (onPort.some((s) => s.family === other && s.address === endpointWildcard)) {
        expect((refusal as InstanceGuardRefusal).state).toContain(`is bound to the IPv${other} wildcard (${endpointWildcard});`);
      } else {
        expect((refusal as InstanceGuardRefusal).state).toContain(LINUX ? `not to ${address} or the IPv${other} wildcard` : `not to ${address} exactly`);
      }
      expect(calls).toEqual([]);
    }
  }, 60_000);
});
