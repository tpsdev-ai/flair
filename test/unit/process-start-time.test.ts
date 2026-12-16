// The I/O adapter around daemon-liveness parsers. One reader — production
// daemon identity and the #1372 scratch-owner stamp share it.
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isStartTimeMatch } from "../../src/lib/daemon-liveness.js";
import {
  procStartSecondMsFromStat,
  readProcessStartSecondMs,
  readProcessStartTimeMs,
} from "../../src/lib/process-start-time.js";

const SRC = readFileSync(join(import.meta.dir, "..", "..", "src", "lib", "process-start-time.ts"), "utf8");
const CODE = SRC.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("readProcessStartTimeMs — shared start-time reader (flair#1372)", () => {
  test("reuses daemon-liveness parsers, does not reimplement them", () => {
    expect(CODE).toMatch(/parseProcStatStartTime/);
    expect(CODE).toMatch(/procStartTimeToEpochMs/);
    expect(CODE).toMatch(/parsePsLstart/);
    expect(CODE).not.toMatch(/lastIndexOf\("\)"\)/);
    expect(CODE).not.toMatch(/Date\.parse/);
  });

  test.skipIf(process.platform !== "darwin")("Darwin readers agree with UTC ps for self and observer pids", () => {
    for (const pid of [process.pid, process.ppid]) {
      const raw = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf-8",
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
        timeout: 2000,
      });
      const expected = Date.parse(`${raw.trim()} UTC`);
      expect(Number.isFinite(expected)).toBe(true);
      expect(readProcessStartTimeMs(pid)).toBe(expected);
      expect(readProcessStartSecondMs(pid)).toBe(expected);
    }
  });

  test("reads this process as a plausible past epoch", () => {
    const ms = readProcessStartTimeMs(process.pid);
    expect(ms).not.toBeNull();
    expect(ms as number).toBeGreaterThan(Date.parse("2020-01-01T00:00:00Z"));
    expect(ms as number).toBeLessThanOrEqual(Date.now());
    const again = readProcessStartTimeMs(process.pid);
    expect(again).not.toBeNull();
    expect(isStartTimeMatch(ms!, again!)).toBe(true);
  });

  test("a non-positive or missing pid is null — fail closed", () => {
    expect(readProcessStartTimeMs(0)).toBeNull();
    expect(readProcessStartTimeMs(-1)).toBeNull();
    expect(readProcessStartTimeMs(2_147_000_000)).toBeNull();
  });
});

describe("readProcessStartSecondMs — Linux whole-second start time (flair#2056)", () => {
  const clkTck = 250;
  const statAt = (starttimeTicks: number): string =>
    `4242 (harper) S 1 4242 4242 0 -1 4194560 100 0 0 0 10 5 0 0 20 0 1 0 ${starttimeTicks} 100000 2000`;
  const systemStat = "cpu 1 2 3 4\nbtime 1700000000\nprocesses 2\n";

  test("truncates ticks at a second boundary and gives the same answer on repeated reads", () => {
    const justBefore = statAt(24_999); // 99.996 s after boot at 250 ticks/s
    expect(procStartSecondMsFromStat(justBefore, systemStat, clkTck)).toBe(1_700_000_099_000);
    expect(procStartSecondMsFromStat(justBefore, systemStat, clkTck)).toBe(1_700_000_099_000);
    expect(procStartSecondMsFromStat(statAt(25_000), systemStat, clkTck)).toBe(1_700_000_100_000);
  });

  test("unreadable or malformed boot and process times fail closed", () => {
    expect(procStartSecondMsFromStat(statAt(24_999), "cpu 1 2 3 4\n", clkTck)).toBeNull();
    expect(procStartSecondMsFromStat("4242 harper S 1 2 3", systemStat, clkTck)).toBeNull();
    expect(procStartSecondMsFromStat(statAt(24_999), systemStat, 0)).toBeNull();
    expect(procStartSecondMsFromStat(statAt(24_999), systemStat, 2.5)).toBeNull();
    expect(readProcessStartSecondMs(0)).toBeNull();
  });
});
