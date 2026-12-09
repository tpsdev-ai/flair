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
  expect(childRunning(4321, () => `4321 (child (fixture)) ${state} 1 2 3`, "linux", () => {})).toBe(state === "S");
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
