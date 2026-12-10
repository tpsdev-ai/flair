/**
 * local-instance-pair-order-3232.test.ts — flair#3232 (flair#3238 round 3,
 * R3-1): proveLocalInstancePair sends the admin credential to the selected
 * loopback ops port only after the OS listener table shows exactly one
 * listener there with a recognized Harper command line and a readable birth
 * identity. A foreign listener on that port receives no request at all, so no
 * Authorization header reaches it.
 *
 * The ops endpoint is a real loopback server that counts every request it
 * receives; the listener table is the module's `osReads` seam.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { proveLocalInstancePair, type InstancePairOsReads } from "../../src/lib/local-instance-pair.ts";

const AUTH = "Basic " + Buffer.from("admin:not-a-secret").toString("base64");
const HARPER_CMDLINE = "node\u0000/opt/flair/node_modules/@harperfast/harper/dist/bin/harper.js\u0000run\u0000.\u0000";
const FORWARDER_CMDLINE = "/usr/bin/socat\u0000TCP-LISTEN:9925,fork\u0000TCP:198.51.100.7:9925\u0000";
const PID = 4242;

let server: Server;
let opsPort: number;
/** Every request the ops endpoint received, with its Authorization header (or null). */
let received: Array<{ method: string; authorization: string | null }> = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    received.push({ method: req.method ?? "", authorization: req.headers.authorization ?? null });
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      // A configuration that pairs this ops port with HTTP port opsPort + 1.
      res.end(JSON.stringify({ http: { port: opsPort + 1 }, operationsApi: { network: { port: opsPort } } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  opsPort = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  received = [];
});

/** A listener table in which every port asked about has these pids, each running `cmdline`. */
function table(pids: number[], cmdline: string | null): { osReads: Partial<InstancePairOsReads> } {
  return {
    osReads: {
      listeners: () => ({ kind: "listeners", pids }),
      birth: (pid) => ({ kind: "birth", id: `${pid}@t0` }),
      commandLine: () => cmdline,
    },
  };
}

const withAuthorization = () => received.filter((r) => r.authorization !== null);

describe("proveLocalInstancePair proves the ops listener before it sends the credential", () => {
  test("a foreign listener on the selected loopback ops port receives no request", async () => {
    const proof = await proveLocalInstancePair(opsPort, AUTH, table([PID], FORWARDER_CMDLINE));
    expect(proof.kind).toBe("unproven");
    expect(withAuthorization()).toEqual([]);
    expect(received).toEqual([]);
  });

  test("a listener whose command line cannot be read receives no request", async () => {
    const proof = await proveLocalInstancePair(opsPort, AUTH, table([PID], null));
    expect(proof.kind).toBe("unproven");
    expect(received).toEqual([]);
  });

  test("two listeners on the ops port receive no request", async () => {
    const proof = await proveLocalInstancePair(opsPort, AUTH, table([PID, PID + 1], HARPER_CMDLINE));
    expect(proof.kind).toBe("unproven");
    expect(received).toEqual([]);
  });

  test("an unreadable listener table sends nothing", async () => {
    const proof = await proveLocalInstancePair(opsPort, AUTH, {
      osReads: { ...table([PID], HARPER_CMDLINE).osReads, listeners: () => ({ kind: "unavailable", reason: "no lsof", remedy: "install lsof" }) },
    });
    expect(proof.kind).toBe("unproven");
    expect(received).toEqual([]);
  });

  test("one Harper listener on both ports: the configuration request carries the credential and the pair is proven", async () => {
    const proof = await proveLocalInstancePair(opsPort, AUTH, table([PID], HARPER_CMDLINE));
    expect(proof).toEqual({ kind: "proven", httpPort: opsPort + 1, httpListener: { kind: "own", pid: PID } });
    expect(received).toEqual([{ method: "POST", authorization: AUTH }]);
  });
});
