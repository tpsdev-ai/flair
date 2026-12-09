import { expect, test } from "bun:test";
import { getFreeAdjacentPorts } from "../helpers/harper-lifecycle";

test("on macOS the adjacent pair uses two allocator ports instead of a lower port from a bind check", async () => {
  const allocated: number[][] = [];
  const probes: Array<[number, string]> = [];
  const result = await getFreeAdjacentPorts(async count => {
    expect(count).toBe(2);
    const pair = allocated.length ? [41002, 41001] : [41000, 41003];
    allocated.push(pair.slice());
    return pair;
  }, async (port, host) => { probes.push([port, host]); return true; }, new Set(), "darwin");
  expect(result).toEqual([41002, 41001]);
  expect(result.every(port => allocated[1].includes(port))).toBe(true);
  expect(probes).toEqual([41002, 41001].flatMap(port => ["127.0.0.1", "0.0.0.0", "::"].map((host): [number, string] => [port, host])));
});

test("adjacent allocation rejects a failed bind probe and an earlier pair", async () => {
  const pairs = [[42000, 42001], [42002, 42003], [42004, 42005]];
  const used = new Set([42000, 42001]);
  let calls = 0;
  expect(await getFreeAdjacentPorts(async () => pairs[calls++], async port => port !== 42002, used, "darwin"))
    .toEqual([42005, 42004]);
  expect(calls).toBe(3);
  expect([...used]).toEqual([42000, 42001, 42005, 42004]);
});

test("adjacent allocation stops after its bounded attempts", async () => {
  let calls = 0;
  await expect(getFreeAdjacentPorts(async () => { calls++; return [43001, 43003]; }, async () => true, new Set(), "darwin"))
    .rejects.toThrow("no free adjacent port pair");
  expect(calls).toBe(20);
});

test("on Linux the HTTP port comes from one allocation and the port below it from a bind check", async () => {
  // Linux hands bind(0) odd ports first, so two allocations are rarely adjacent;
  // requiring them can exhaust the bounded attempts there (the odd-only allocation case).
  const counts: number[] = [];
  const result = await getFreeAdjacentPorts(async count => {
    counts.push(count);
    return [44001];
  }, async () => true, new Set(), "linux");
  expect(result).toEqual([44001, 44000]);
  expect(counts).toEqual([1]);
});

test("on Linux odd-only allocations still yield a pair", async () => {
  let next = 45001;
  const result = await getFreeAdjacentPorts(async count => {
    const ports = Array.from({ length: count }, () => { const p = next; next += 2; return p; });
    return ports;
  }, async () => true, new Set(), "linux");
  expect(result).toEqual([45001, 45000]);
});
