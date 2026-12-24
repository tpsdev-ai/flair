/**
 * config-observe-replaced-target.test.ts — a config writer whose target is
 * replaced while it resolves the path looks again, and both edits survive.
 *
 * On Linux, Bun's `realpathSync` reports ENOENT when another process renames a
 * new file over the target during the call. This file forces that order on every
 * platform: the first call for the settings link lets the other production writer
 * run to its end, then reports ENOENT as Bun does.
 *
 * Isolated: it owns its `node:fs` mock (only `realpathSync` is replaced).
 */
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

const realFs = { ...(require("node:fs") as typeof import("node:fs")) };

let settings = "";
let failures = 0;
let calls = 0;
let duringFirstCall: (() => void) | null = null;

mock.module("node:fs", () => ({
  ...realFs,
  realpathSync: Object.assign((path: string) => {
    if (path !== settings) return realFs.realpathSync(path);
    calls += 1;
    const other = duringFirstCall;
    duringFirstCall = null;
    other?.();
    if (failures > 0) {
      failures -= 1;
      throw Object.assign(new Error(`ENOENT: no such file or directory, lstat '${path}'`), { code: "ENOENT" });
    }
    return realFs.realpathSync(path);
  }, { native: realFs.realpathSync.native }),
}));

const { installHook } = await import("../../src/hook-install.ts");
const { wireClaudeCode } = await import("../../src/install/clients.ts");
const { withHome } = await import("../../src/lib/home.ts");

const flairUrl = "http://127.0.0.1:19926";
let home = "";
let claudeJson = "";
beforeEach(() => {
  home = realFs.mkdtempSync(join(tmpdir(), "flair-observe-replaced-"));
  claudeJson = join(home, ".claude.json");
  realFs.writeFileSync(claudeJson, '{"mcpServers":{}}\n');
  realFs.mkdirSync(join(home, ".claude"));
  settings = join(home, ".claude", "settings.json");
  realFs.symlinkSync(claudeJson, settings);
  calls = 0;
  failures = 0;
  duringFirstCall = null;
});
afterEach(() => realFs.rmSync(home, { recursive: true, force: true }));

const install = () => installHook({ homeDir: home, harness: "claude-code", agentId: "hookbot", flairUrl });

test("the target is replaced while the hook writer resolves it: both edits are in the file", () => {
  let wired: { ok: boolean } | null = null;
  failures = 1;
  duringFirstCall = () => {
    wired = withHome(home, () => wireClaudeCode({ FLAIR_AGENT_ID: "racebot", FLAIR_URL: flairUrl, FLAIR_CLIENT: "claude-code" }));
  };
  const result = install();
  const config = JSON.parse(realFs.readFileSync(claudeJson, "utf-8"));
  expect(wired).toMatchObject({ ok: true });
  expect(config.mcpServers.flair.env.FLAIR_AGENT_ID).toBe("racebot");
  expect(config.hooks?.SessionStart, result.message).toHaveLength(1);
  expect(result.ok).toBe(true);
});

test("a target that never resolves is given up after five calls, with nothing written", () => {
  failures = 100;
  const before = realFs.readFileSync(claudeJson, "utf-8");
  const result = install();
  expect(result.ok).toBe(false);
  expect(result.message).toContain(`cannot resolve ${settings} to a target`);
  // The link leads to an existing file: do not advise removing it.
  expect(result.message).not.toContain("remove the link");
  expect(calls).toBe(5);
  expect(realFs.readFileSync(claudeJson, "utf-8")).toBe(before);
});
