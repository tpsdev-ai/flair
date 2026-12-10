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
