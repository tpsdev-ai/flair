import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { childRunning } from "../helpers/child-running.ts";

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
