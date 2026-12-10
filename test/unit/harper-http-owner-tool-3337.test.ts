import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

for (const platform of ["linux", "darwin"] as const) {
  test(`${platform} default tool lookup checks PATH and executable permission`, () => {
    const fixture = mkdtempSync(join(tmpdir(), "flair-owner-path-"));
    const originalPath = process.env.PATH;
    const required = socketOwnerTool(platform)!;
    const expectMissing = () => {
      expect(() => assertSocketOwnerTool(platform)).toThrow(`'${required.tool}' is not on PATH`);
      expect(() => assertSocketOwnerTool(platform)).toThrow(`Install ${required.package}`);
    };
    try {
      process.env.PATH = "";
      expectMissing();
      process.env.PATH = fixture;
      expectMissing();
      const toolPath = join(fixture, required.tool);
      writeFileSync(toolPath, "#!/bin/sh\n", { mode: 0o644 });
      expectMissing();
      chmodSync(toolPath, 0o755);
      expect(() => assertSocketOwnerTool(platform)).not.toThrow();
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      rmSync(fixture, { recursive: true, force: true });
    }
  });
}

test("host default tool lookup refuses naming the tool and package", () => {
  if (!supportedPlatform) return;
  const originalPath = process.env.PATH;
  const required = socketOwnerTool()!;
  try {
    process.env.PATH = "";
    expect(() => assertSocketOwnerTool()).toThrow(`'${required.tool}' is not on PATH`);
    expect(() => assertSocketOwnerTool()).toThrow(`Install ${required.package}`);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
});

test("startHarper refuses before tree work when the listener tool is missing", async () => {
  if (!supportedPlatform) return;
  if (process.env.HARPER_HTTP_URL) throw new Error("test requires local spawn");
  const fixture = mkdtempSync(join(tmpdir(), "flair-owner-precheck-"));
  const installDir = join(fixture, "install");
  const tool = socketOwnerTool()!.tool;
  const lookedUp: string[] = [];
  try {
    // This Flair source root has no dist, so freshness refuses a skipped or moved pre-check before tree work or spawn.
    mkdirSync(join(fixture, "resources"));
    writeFileSync(join(fixture, "package.json"), JSON.stringify({ name: "@tpsdev-ai/flair", main: "./dist/resources/in-process-api.js" }));
    await expect(startHarper({
      cwd: fixture, installDir,
      socketOwnerToolOnPath: file => { lookedUp.push(file); return false; },
    })).rejects.toThrow(`'${tool}' is not on PATH`);
    expect(lookedUp).toEqual([tool]);
    expect(existsSync(installDir)).toBe(false);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
