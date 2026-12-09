import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { childRunning } from "../helpers/child-running.ts";

test("an initial signal-0 EPERM is thrown", () => {
  const eperm = Object.assign(new Error("denied"), { code: "EPERM" });
  const calls: Array<[number, number]> = [];
  expect(() => childRunning(4321, undefined, "linux", (pid, signal) => {
    calls.push([pid, signal]);
    throw eperm;
  })).toThrow(eperm);
  expect(calls).toEqual([[4321, 0]]);
});

test("a signal-0 EPERM after a failed stat read is thrown", () => {
  const eperm = Object.assign(new Error("denied"), { code: "EPERM" });
  const calls: Array<[number, number]> = [];
  const readStat = (path: string): string => {
    expect(path).toBe("/proc/4321/stat");
    throw new Error("injected stat read failure");
  };
  expect(() => childRunning(4321, readStat, "linux", (pid, signal) => {
    calls.push([pid, signal]);
    if (calls.length === 2) throw eperm;
  })).toThrow(eperm);
  expect(calls).toEqual([[4321, 0], [4321, 0]]);
});

test.each(["Z", "X", "S"])("Linux stat state %s determines liveness", state => {
  let readPath: string | undefined;
  expect(childRunning(4321, path => {
    readPath = path;
    return `4321 (child (fixture)) ${state} 1 2 3`;
  }, "linux", () => {})).toBe(state === "S");
  expect(readPath).toBe("/proc/4321/stat");
});

test("a live pid whose stat read fails is reported running", () => {
  const readStat = (): string => {
    throw new Error("injected stat read failure");
  };
  expect(childRunning(process.pid, readStat, "linux")).toBe(true);
});

test("a live pid with a readable stat is reported running", () => {
  expect(childRunning(process.pid, undefined, "linux")).toBe(true);
});

test("a pid that is gone is reported not running", async () => {
  const child = spawn(process.execPath, ["--eval", "0"], { stdio: "ignore", timeout: 10_000 });
  const pid = child.pid as number;
  expect(pid).toBeGreaterThan(0);
  await new Promise<void>(resolve => child.once("exit", () => resolve()));
  expect(childRunning(pid)).toBe(false);
}, 20_000);

test("ESRCH after a failed stat read reports the pid stopped", () => {
  const esrch = Object.assign(new Error("gone"), { code: "ESRCH" });
  const calls: Array<[number, number]> = [];
  expect(childRunning(4321, () => { throw new Error("stat failed"); }, "linux", (pid, signal) => {
    calls.push([pid, signal]);
    if (calls.length === 2) throw esrch;
  })).toBe(false);
  expect(calls).toEqual([[4321, 0], [4321, 0]]);
});

test("a successful signal on Darwin reports running without reading Linux stat", () => {
  let reads = 0;
  const calls: Array<[number, number]> = [];
  expect(childRunning(4321, () => { reads++; return "4321 (child) Z"; }, "darwin", (pid, signal) => {
    calls.push([pid, signal]);
  })).toBe(true);
  expect(reads).toBe(0);
  expect(calls).toEqual([[4321, 0]]);
});

test("the default platform selects whether to read Linux stat", () => {
  let reads = 0;
  expect(childRunning(4321, () => { reads++; return "4321 (child) Z"; }, undefined, () => {})).toBe(process.platform !== "linux");
  expect(reads).toBe(process.platform === "linux" ? 1 : 0);
});
