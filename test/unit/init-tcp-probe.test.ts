import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { createConnection } from "node:net";
import { localPortState } from "../../src/lib/init-tcp-probe.js";

/** An array holds one outcome for each attempt; a string is the outcome of all of them. */
function connector(outcomes: Record<string, string | string[]>) {
  const hosts: string[] = [];
  const limits: number[] = [];
  let closed = 0;
  const connect = (({ host }: { host: string }) => {
    hosts.push(host);
    const socket = new EventEmitter();
    Object.assign(socket, { setTimeout: (ms: number) => { limits.push(ms); }, destroy: () => { closed++; } });
    const next = outcomes[host];
    const outcome = Array.isArray(next) ? next.shift() : next;
    queueMicrotask(() => {
      if (outcome === "connect" || outcome === "timeout") socket.emit(outcome);
      else socket.emit("error", Object.assign(new Error("fixture"), { code: outcome }));
    });
    return socket;
  }) as unknown as typeof createConnection;
  return { connect, hosts, limits, closed: () => closed };
}

for (const host of ["127.0.0.1", "0.0.0.0", "::"]) {
  test(`free ${host} checks IPv4 loopback and closes its socket`, async () => {
    const fake = connector({ "127.0.0.1": "ECONNREFUSED" });
    expect(await localPortState(20991, host, fake.connect)).toBe("free");
    expect(fake.hosts).toEqual(["127.0.0.1"]);
    expect(fake.closed()).toBe(1);
  });
}

for (const outcome of ["connect", "timeout", "EACCES"]) {
  test(`a free configured host cannot hide a loopback ${outcome}`, async () => {
    const fake = connector({ "127.0.0.2": "ECONNREFUSED", "127.0.0.1": outcome });
    expect(await localPortState(20991, "127.0.0.2", fake.connect)).toBe(outcome === "connect" ? "listening" : "unknown");
    const loopback = Array(outcome === "timeout" ? 3 : 1).fill("127.0.0.1");
    expect(fake.hosts).toEqual(["127.0.0.2", ...loopback]);
    expect(fake.closed()).toBe(fake.hosts.length);
  });
}

for (const [attempts, state] of [
  [["connect"], "listening"],
  [["ECONNREFUSED"], "free"],
  [["EACCES"], "unknown"],
  [["ETIMEDOUT"], "unknown"],
  [["timeout", "connect"], "listening"],
  [["timeout", "ECONNREFUSED"], "free"],
  [["timeout", "EACCES"], "unknown"],
  [["timeout", "timeout", "connect"], "listening"],
  [["timeout", "timeout", "ECONNREFUSED"], "free"],
  [["timeout", "timeout", "timeout"], "unknown"],
] as const) {
  test(`${attempts.join(", then ")}: ${state} after ${attempts.length} of at most 3 attempts of 1 s`, async () => {
    const fake = connector({ "127.0.0.1": [...attempts] });
    expect(await localPortState(20991, "127.0.0.1", fake.connect)).toBe(state);
    expect(fake.limits).toEqual(attempts.map(() => 1000));
    expect(fake.closed()).toBe(attempts.length);
  });
}

test("a configured host without an answer is repeated before loopback is checked", async () => {
  const fake = connector({ "127.0.0.2": ["timeout", "ECONNREFUSED"], "127.0.0.1": "ECONNREFUSED" });
  expect(await localPortState(20991, "127.0.0.2", fake.connect)).toBe("free");
  expect(fake.hosts).toEqual(["127.0.0.2", "127.0.0.2", "127.0.0.1"]);
});

test("a synchronous connect failure remains unknown and is not repeated", async () => {
  let calls = 0;
  const connect = (() => { calls++; throw new Error("fixture"); }) as typeof createConnection;
  expect(await localPortState(20991, "127.0.0.1", connect)).toBe("unknown");
  expect(calls).toBe(1);
});
