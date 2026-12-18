// Module mocks are process-global, so this adapter test runs in the isolated lane.
import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";

const KERNEL_EPOCH = Date.UTC(2026, 9, 10, 5, 37, 16);
const T0 = KERNEL_EPOCH + 180_000;
const LSTART = "Sat Oct 10 05:37:16 2026";
const TARGET_PID = process.pid + 1000;
let clock = T0;
let psDurationMs = 0;
let psOutput = LSTART;
let psThrows = false;
let psCalls: { timeout: number; at: number; pid: string; env: Record<string, string> }[] = [];

mock.module("node:child_process", () => ({
  ...childProcess,
  execFileSync: (command: string, args: string[], options: { timeout: number; env: Record<string, string>; killSignal: string }) => {
    expect(command).toBe("ps");
    expect(args.slice(0, 3)).toEqual(["-o", "lstart=", "-p"]);
    expect(options.killSignal).toBe("SIGKILL");
    psCalls.push({ timeout: options.timeout, at: clock, pid: args[3], env: options.env });
    clock += psDurationMs;
    if (psThrows) throw new Error("ps timed out");
    return psOutput;
  },
}));

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
let now: ReturnType<typeof spyOn>;
let uptime: ReturnType<typeof spyOn>;
let originalTZ: string | undefined;
beforeEach(() => {
  clock = T0;
  psDurationMs = 0;
  psOutput = LSTART;
  psThrows = false;
  psCalls = [];
  originalTZ = process.env.TZ;
  process.env.TZ = "Asia/Kathmandu";
  now = spyOn(Date, "now").mockImplementation(() => clock);
  uptime = spyOn(process, "uptime").mockReturnValue(10);
});
afterEach(() => {
  now.mockRestore();
  uptime.mockRestore();
  if (originalTZ === undefined) delete process.env.TZ;
  else process.env.TZ = originalTZ;
});
afterAll(() => Object.defineProperty(process, "platform", originalPlatform));

const { readProcessStartSecondMs, readProcessStartTimeMs } = await import("../../src/lib/process-start-time.js");

for (const reader of [readProcessStartSecondMs, readProcessStartTimeMs]) {
  for (const pid of [process.pid, TARGET_PID]) {
    test(`${reader.name} returns the kernel birth after delayed exec for ${pid === process.pid ? "self" : "observer"}`, () => {
      // Runtime starts 170 seconds after kernel birth, across a minute boundary.
      expect(Date.now() - process.uptime() * 1000 - KERNEL_EPOCH).toBe(170_000);
      const value = reader(pid);
      expect(value).not.toBeNull();
      expect(Math.abs(value! - KERNEL_EPOCH)).toBeLessThanOrEqual(2000);
      expect(value).toBe(KERNEL_EPOCH);
      expect(psCalls).toHaveLength(1);
      expect(psCalls[0].pid).toBe(String(pid));
      expect(psCalls[0].env.TZ).toBe("UTC");
      expect(psCalls[0].env.LC_ALL).toBe("C");
      expect(new Date(KERNEL_EPOCH).getTimezoneOffset()).toBe(-345);
    });
  }

  test(`${reader.name} returns null for empty, malformed or failed ps output`, () => {
    for (const output of ["", "   ", "not a date"]) {
      psOutput = output;
      expect(reader(TARGET_PID)).toBeNull();
    }
    psThrows = true;
    expect(reader(TARGET_PID)).toBeNull();
  });
}

test("target ps timeout is capped and respects the remaining deadline on later reads", () => {
  const deadline = T0 + 60_000;
  psDurationMs = 200;
  expect(readProcessStartTimeMs(TARGET_PID, deadline)).toBe(KERNEL_EPOCH);
  clock = deadline - 1000;
  expect(readProcessStartTimeMs(TARGET_PID, deadline)).toBe(KERNEL_EPOCH);
  expect(psCalls.map((call) => call.timeout)).toEqual([2000, 1000]);
  for (const call of psCalls) {
    expect(call.pid).toBe(String(TARGET_PID));
    expect(call.timeout).toBeLessThanOrEqual(deadline - call.at);
  }
});

test("target ps timeout honours a deadline shorter than the per-call cap", () => {
  expect(readProcessStartTimeMs(TARGET_PID, T0 + 1500)).toBe(KERNEL_EPOCH);
  expect(psCalls.map((call) => call.timeout)).toEqual([1500]);
});

test("an expired deadline does not spawn ps", () => {
  expect(readProcessStartTimeMs(TARGET_PID, T0)).toBeNull();
  expect(readProcessStartTimeMs(TARGET_PID, T0 - 1)).toBeNull();
  expect(psCalls).toHaveLength(0);
});
