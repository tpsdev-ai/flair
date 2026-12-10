import { expect, test } from "bun:test";
import { DOCTOR_CHECK_IDS, runDoctorChecks } from "../../src/lib/doctor-run.ts";

const base = { homeDir: "/tmp", cwd: "/tmp", detectedClientIds: [] as string[] };

function ownerResult(owner: unknown) {
  const run = runDoctorChecks({ ...base, httpListenerOwner: owner as never });
  return run.results.find((result) => result.id === "http-listener-owner");
}

test("flair#3324 — the HTTP listener owner is a doctor catalog check", () => {
  expect(DOCTOR_CHECK_IDS).toContain("http-listener-owner");
});

test("a foreign holder is a FAIL naming the holder", () => {
  const row = ownerResult({ kind: "foreign", port: 19926, holderPids: [2222], ownPid: 1111 });
  expect(row?.status).toBe("fail");
  expect(row?.detail).toContain("HTTP port 19926 is held by process 2222");
  expect(row?.detail).toContain("this instance's Harper (pid 1111)");
});

test("this instance's own listener is a PASS", () => {
  const row = ownerResult({ kind: "own", pid: 1111 });
  expect(row?.status).toBe("pass");
  expect(row?.detail).toContain("pid 1111");
});

test("an unreadable listener table is a WARN", () => {
  const row = ownerResult({ kind: "unavailable", reason: "lsof does not exist" });
  expect(row?.status).toBe("warn");
  expect(row?.detail).toContain("lsof does not exist");
});

test("no observed owner is a skip, not a pass", () => {
  const row = ownerResult(null);
  expect(row?.status).toBe("skip");
});

test("doctor fails for an identified non-2xx foreign holder", () => {
  const row = ownerResult({ kind: "foreign", port: 19926, holderPids: [2222], ownPid: 1111, holderCommands: { 2222: "node server.js" } });
  expect(row?.status).toBe("fail");
  expect(row?.detail).toContain("HTTP port 19926 is held by process 2222");
});

test("doctor warns when a live port has no attributed pid", () => {
  const row = ownerResult({
    kind: "unavailable",
    reason: "a TCP connection to HTTP port 19926 succeeded, but no listening process could be attributed to it",
    remedy: "Run this command where it can inspect the process serving that port.",
  });
  expect(row?.status).toBe("warn");
  expect(row?.detail).toContain("TCP connection");
});

test("doctor warns with both listener sockets", () => {
  const row = ownerResult({
    kind: "own",
    pid: 1111,
    foreign: [{ port: 19926, pid: 2222, address: "127.0.0.1", family: 4 }],
  });
  expect(row?.status).toBe("warn");
  expect(row?.detail).toContain("127.0.0.1:19926 (pid 2222, IPv4)");
  expect(row?.detail).toContain("pid 1111");
});

test("doctor prints the holder command", () => {
  const row = ownerResult({
    kind: "foreign",
    port: 19926,
    holderPids: [2222],
    ownPid: 1111,
    holderCommands: { 2222: "node /srv/app/server.js" },
  });
  expect(row?.status).toBe("fail");
  expect(row?.detail).toContain("node /srv/app/server.js");
});
