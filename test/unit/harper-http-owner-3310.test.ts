import { expect, test } from "bun:test";
import { checkHttpPortOwner, httpSocketOwners, PortInUseError } from "../helpers/harper-http-owner";
import { waitForFlairReady } from "../helpers/flair-readiness";

const schema = { Memory: {}, Agent: {}, Relationship: {} };
const urls = { httpURL: "http://127.0.0.1:41001", opsURL: "http://127.0.0.1:41000" };

test("darwin lookup asks lsof for listening pids on the chosen HTTP port", () => {
  const owners = httpSocketOwners(41001, "darwin", (file, args) => {
    expect(file).toBe("lsof");
    expect(args).toEqual(["-nP", "-iTCP:41001", "-sTCP:LISTEN", "-t"]);
    return "123\n123\n";
  });
  expect(owners.pids).toEqual([123]);
  expect(owners.available).toBe(true);
  expect(owners.unidentified).toBe(0);
});

test("linux lookup reads the listening pid from ss", () => {
  const owners = httpSocketOwners(41001, "linux", (file, args) => {
    expect(file).toBe("ss");
    expect(args).toEqual(["-H", "-ltnp", "sport = :41001"]);
    return 'LISTEN 0 511 127.0.0.1:41001 0.0.0.0:* users:(("node",pid=456,fd=20))\n';
  });
  expect(owners.pids).toEqual([456]);
  expect(owners.available).toBe(true);
  expect(owners.unidentified).toBe(0);
});

test("lookup distinguishes no listener from an unavailable tool or hidden pid", () => {
  const none = httpSocketOwners(41001, "darwin", () => { throw { status: 1, stdout: "", stderr: "" }; });
  expect(none).toEqual({ available: true, pids: [], detail: "lsof: no listener", lines: [], unidentified: 0 });
  expect(httpSocketOwners(41001, "linux", () => "").pids).toEqual([]);
  const hidden = httpSocketOwners(41001, "linux", () => 'LISTEN 0 511 *:41001 *:*');
  expect(hidden.available).toBe(false);
  expect(hidden.unidentified).toBe(1);
  expect(hidden.detail).toContain("LISTEN 0 511 *:41001 *:*");
  expect(httpSocketOwners(41001, "darwin", () => "not a pid").available).toBe(false);
  for (const platform of ["darwin", "linux"] as const) {
    const owner = httpSocketOwners(41001, platform, () => { throw { code: "ENOENT" }; });
    const check = checkHttpPortOwner(41001, 123, () => owner);
    expect(check.owned).toBe(false);
    expect(check.unavailableDetail).toMatch(/^(lsof|ss) unavailable or failed \(ENOENT\)$/);
  }
});

test("a foreign listener raises the retryable error naming port and pid", () => {
  const lookup = () => ({ pids: [456], available: true, detail: "stub listener", lines: [], unidentified: 0 });
  expect(() => checkHttpPortOwner(41001, 123, lookup)).toThrow(PortInUseError);
  expect(() => checkHttpPortOwner(41001, 123, lookup)).toThrow(/port 41001.*another process.*pid 456.*Harper pid 123/);
  expect(checkHttpPortOwner(41001, 123, () => ({ ...lookup(), pids: [123] })).owned).toBe(true);
  expect(checkHttpPortOwner(41001, 123, () => ({ ...lookup(), pids: [] })).owned).toBe(false);
});

test("readiness refuses another process even if its response would pass the route gate", async () => {
  let requests = 0;
  await expect(waitForFlairReady({
    httpURL: "http://127.0.0.1:41001", opsURL: "http://127.0.0.1:41000", timeoutMs: 100,
    checkHttpInstance: () => checkHttpPortOwner(41001, 123, () => ({ pids: [456], available: true, detail: "stub", lines: [], unidentified: 0 })),
    request: async () => { requests++; return Response.json({ ok: true }); },
  })).rejects.toThrow(PortInUseError);
  expect(requests).toBe(0);
});

test("ss parser keeps an identified pid beside a pid-less listener line", () => {
  const owner = httpSocketOwners(41001, "linux", () =>
    'LISTEN 0 511 127.0.0.1:41001 0.0.0.0:* users:(("node",pid=123,fd=20))\n' +
    'LISTEN 0 511 [::1]:41001 [::]:*\n');
  expect(owner.pids).toEqual([123]);
  expect(owner.unidentified).toBe(1);
  expect(owner.available).toBe(false);
  expect(owner.lines).toHaveLength(2);
  expect(owner.lines[1]).toContain("[::1]:41001");
});

test("Harper's pid beside a pid-less listener line is a second listener", () => {
  const owner = httpSocketOwners(41001, "linux", () =>
    'LISTEN 0 511 127.0.0.1:41001 0.0.0.0:* users:(("node",pid=123,fd=20))\n' +
    'LISTEN 0 511 [::1]:41001 [::]:*\n');
  expect(() => checkHttpPortOwner(41001, 123, () => owner)).toThrow(PortInUseError);
  expect(() => checkHttpPortOwner(41001, 123, () => owner)).toThrow(/another listener has no identified pid.*\[::1\]:41001/);
});

test("one unavailable sample is retried and the start becomes ready", async () => {
  let probes = 0;
  const paths: string[] = [];
  const unavailable = httpSocketOwners(41001, "linux", () => "LISTEN 0 0 127.0.0.1:41001 0.0.0.0:*\n");
  await waitForFlairReady({ ...urls, timeoutMs: 500, pollMs: 1,
    checkHttpInstance: () => ++probes === 1
      ? { owned: false, unavailableDetail: unavailable.detail }
      : { owned: true },
    request: async url => {
      paths.push(new URL(url).pathname);
      return url === urls.opsURL ? Response.json(schema) : Response.json({ ok: true });
    },
  });
  expect(probes).toBe(2);
  expect(paths).toEqual(["/", "/HealthDetail"]);
});

test("an unavailable run fails at the deadline with the last raw lines", async () => {
  let elapsed = 0;
  const detail = httpSocketOwners(41001, "linux", () => "LISTEN 0 0 127.0.0.1:41001 0.0.0.0:*\n").detail;
  await expect(waitForFlairReady({ ...urls, timeoutMs: 30, pollMs: 1, now: () => elapsed,
    checkHttpInstance: () => ({ owned: false, unavailableDetail: detail }),
    request: async () => { elapsed += 10; return new Response("not ready", { status: 404 }); },
  })).rejects.toThrow(/has no verified Harper listener.*Last socket owner sample: ss could not identify the listening pid: LISTEN 0 0 127\.0\.0\.1:41001 0\.0\.0\.0:\*/s);
});
