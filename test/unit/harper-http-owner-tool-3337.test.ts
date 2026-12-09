import { expect, test } from "bun:test";
import { assertSocketOwnerTool, socketOwnerTool } from "../helpers/harper-http-owner";
import { startHarper } from "../helpers/harper-lifecycle";

const supportedPlatform = process.platform === "linux" || process.platform === "darwin";

test("Linux without ss fails naming ss and iproute2", () => {
  expect(() => assertSocketOwnerTool("linux", () => false)).toThrow(/'ss' is not on PATH/);
  expect(() => assertSocketOwnerTool("linux", () => false)).toThrow(/Install iproute2/);
  expect(() => assertSocketOwnerTool("linux", () => true)).not.toThrow();
});

test("macOS without lsof fails naming lsof", () => {
  expect(() => assertSocketOwnerTool("darwin", () => false)).toThrow(/'lsof' is not on PATH/);
  expect(() => assertSocketOwnerTool("darwin", () => false)).toThrow(/Install lsof/);
  expect(() => assertSocketOwnerTool("darwin", () => true)).not.toThrow();
});

test("startHarper refuses before spawning when the listener tool is missing", async () => {
  if (!supportedPlatform) return;
  if (process.env.HARPER_HTTP_URL) throw new Error("test requires local spawn");
  const tool = socketOwnerTool()!.tool;
  const lookedUp: string[] = [];
  await expect(startHarper({
    // A cwd without a checkout dist keeps a skipped pre-check from reaching a spawn.
    cwd: import.meta.dir,
    socketOwnerToolOnPath: file => { lookedUp.push(file); return false; },
  })).rejects.toThrow(new RegExp(`'${tool}' is not on PATH`));
  expect(lookedUp).toEqual([tool]);
});
