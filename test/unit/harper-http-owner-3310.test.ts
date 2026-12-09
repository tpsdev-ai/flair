import { expect, test } from "bun:test";
import { checkHttpPortOwner, httpSocketOwners, PortInUseError } from "../helpers/harper-http-owner";
import { waitForFlairReady } from "../helpers/flair-readiness";

test("darwin lookup asks lsof for listening pids on the chosen HTTP port", () => {
  const owners = httpSocketOwners(41001, "darwin", (file, args) => {
    expect(file).toBe("lsof");
    expect(args).toEqual(["-nP", "-iTCP:41001", "-sTCP:LISTEN", "-t"]);
    return "123\n123\n";
  });
  expect(owners.pids).toEqual([123]);
  expect(owners.available).toBe(true);
});

test("linux lookup reads the listening pid from ss", () => {
  const owners = httpSocketOwners(41001, "linux", (file, args) => {
    expect(file).toBe("ss");
    expect(args).toEqual(["-H", "-ltnp", "sport = :41001"]);
    return 'LISTEN 0 511 127.0.0.1:41001 0.0.0.0:* users:(("node",pid=456,fd=20))\n';
  });
  expect(owners.pids).toEqual([456]);
  expect(owners.available).toBe(true);
});

test("lookup distinguishes no listener from an unavailable tool or hidden pid", () => {
  expect(httpSocketOwners(41001, "darwin", () => { throw { status: 1, stdout: "", stderr: "" }; }))
    .toEqual({ available: true, pids: [], detail: "lsof: no listener" });
  expect(httpSocketOwners(41001, "linux", () => "").pids).toEqual([]);
  expect(httpSocketOwners(41001, "linux", () => 'LISTEN 0 511 *:41001 *:*').available).toBe(false);
  expect(httpSocketOwners(41001, "darwin", () => "not a pid").available).toBe(false);
  for (const platform of ["darwin", "linux"] as const) {
    const owner = httpSocketOwners(41001, platform, () => { throw { code: "ENOENT" }; });
    expect(() => checkHttpPortOwner(41001, 123, () => owner)).toThrow(/port 41001: (lsof|ss) unavailable or failed/);
  }
});

test("a foreign listener raises the retryable error naming port and pid", () => {
  const lookup = () => ({ pids: [456], available: true, detail: "stub listener" });
  expect(() => checkHttpPortOwner(41001, 123, lookup)).toThrow(PortInUseError);
  expect(() => checkHttpPortOwner(41001, 123, lookup)).toThrow(/port 41001.*another process.*pid 456.*Harper pid 123/);
  expect(checkHttpPortOwner(41001, 123, () => ({ ...lookup(), pids: [123] }))).toBe(true);
  expect(checkHttpPortOwner(41001, 123, () => ({ ...lookup(), pids: [] }))).toBe(false);
});

test("readiness refuses another process even if its response would pass the route gate", async () => {
  let requests = 0;
  await expect(waitForFlairReady({
    httpURL: "http://127.0.0.1:41001", opsURL: "http://127.0.0.1:41000", timeoutMs: 100,
    checkHttpInstance: () => checkHttpPortOwner(41001, 123, () => ({ pids: [456], available: true, detail: "stub" })),
    request: async () => { requests++; return Response.json({ ok: true }); },
  })).rejects.toThrow(PortInUseError);
  expect(requests).toBe(0);
});

test("linux lookup refuses a mixture of identified and hidden listeners", () => {
  const owner = httpSocketOwners(41001, "linux", () =>
    'LISTEN 0 511 127.0.0.1:41001 0.0.0.0:* users:(("node",pid=123,fd=20))\n' +
    'LISTEN 0 511 [::1]:41001 [::]:*\n');
  expect(owner).toEqual({ pids: [], available: false, detail: "ss could not identify the listening pid" });
  expect(() => checkHttpPortOwner(41001, 123, () => owner)).toThrow(/could not identify the listening pid/);
});
