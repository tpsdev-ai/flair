/**
 * hook-held-is-a-failure.test.ts — a hook writer that wrote nothing because the
 * config section stopped before it looked at the file reports a failure.
 *
 * The section reports `held` in two cases: the writer's own decision to leave
 * the entry (the pin guard, a success), and its own stop before that decision
 * (the path does not resolve, or the file changed between the look before the
 * lock and the one under it). The second used to come back as `ok: true`.
 *
 * Both orders are forced. A dangling link never resolves. For the changed file,
 * the section waits at its `preObserve` barrier while another process removes
 * the settings file and then lets it go on.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installContinuityHooks, installHook, repinSessionStartHook, uninstallContinuityHooks, uninstallHook } from "../../src/hook-install.ts";

const harness = "claude-code" as const;
const flairUrl = "http://127.0.0.1:19926";
const ORIGINAL_BARRIER = process.env.FLAIR_TEST_CRITICAL_BARRIER;

let home: string;
let settings: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "flair-hook-held-"));
  mkdirSync(join(home, ".claude"));
  settings = join(home, ".claude", "settings.json");
});
afterEach(() => {
  if (ORIGINAL_BARRIER === undefined) delete process.env.FLAIR_TEST_CRITICAL_BARRIER;
  else process.env.FLAIR_TEST_CRITICAL_BARRIER = ORIGINAL_BARRIER;
  rmSync(home, { recursive: true, force: true });
});

/** argv: the writer's barrier file, the file to remove, the release file. */
const REMOVE_WHEN_WAITING = `
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
const [waiting, target, go] = process.argv.slice(2);
const deadline = Date.now() + 10_000;
while (!existsSync(waiting) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
unlinkSync(target);
writeFileSync(go, "1");
`;

const writers: Array<[string, (dryRun?: boolean) => { ok: boolean; message: string }]> = [
  ["installHook", (dryRun) => installHook({ homeDir: home, harness, agentId: "bot", flairUrl, dryRun })],
  ["uninstallHook", (dryRun) => uninstallHook({ homeDir: home, harness, dryRun })],
  ["installContinuityHooks", (dryRun) => installContinuityHooks({ homeDir: home, harness, agentId: "bot", flairUrl, dryRun })],
  ["uninstallContinuityHooks", (dryRun) => uninstallContinuityHooks({ homeDir: home, harness, dryRun })],
];

describe("a hook writer held before it could decide reports a failure", () => {
  /** The refusal names the missing file, not only the link, and what to do. */
  const expectBrokenLink = (result: { ok: boolean; message: string }) => {
    expect(result.message).toContain(`cannot resolve ${settings} to a target: it is a link to ${join(home, "missing.json")}`);
    expect(result.message).toContain("create that file or remove the link");
    expect(result.ok).toBe(false);
    expect(lstatSync(settings).isSymbolicLink()).toBe(true);
    expect(existsSync(join(home, "missing.json"))).toBe(false);
  };

  for (const [name, run] of writers) {
    it(`${name}: a settings link to a missing file, also in a dry run`, () => {
      symlinkSync(join(home, "missing.json"), settings);
      expectBrokenLink(run());
      expectBrokenLink(run(true));
    });

    it(`${name}: the settings file is removed after the first look`, async () => {
      writeFileSync(settings, "{}\n");
      const barrier = join(home, "barrier");
      mkdirSync(barrier);
      // The writer blocks this process, so another one makes the change.
      const script = join(home, "remove.mjs");
      writeFileSync(script, REMOVE_WHEN_WAITING);
      const other = spawn("bun", [script, join(barrier, `${process.pid}.preObserve`), settings, join(barrier, "go")], { stdio: "ignore" });
      const closed = new Promise((resolve) => other.on("close", resolve));
      process.env.FLAIR_TEST_CRITICAL_BARRIER = barrier;
      const result = run();
      await closed;
      expect(result.message).toContain("held: the configured entry's type changed");
      expect(result.ok).toBe(false);
      expect(readdirSync(join(home, ".claude"))).toEqual([]);
    }, 20_000);
  }

  const unresolved: Array<[string, string, boolean, () => string]> = [
    ["a loop of links", "ELOOP", false, () => { symlinkSync(join(home, "loop.json"), join(home, "loop.json")); return "loop.json"; }],
    // root reads through a closed directory, so this case needs another user.
    ["a file in a directory without permission", "EACCES", process.getuid?.() === 0, () => {
      mkdirSync(join(home, "closed"));
      writeFileSync(join(home, "closed", "settings.json"), "{}\n");
      chmodSync(join(home, "closed"), 0o000);
      return join("closed", "settings.json");
    }],
  ];
  for (const [what, code, skip, make] of unresolved) {
    it.skipIf(skip)(`a settings link to ${what} is reported with its own error, not as a missing file`, () => {
      const target = join(home, make());
      symlinkSync(target, settings);
      try {
        for (const [name, run] of writers) for (const dryRun of [false, true]) {
          const { ok, message } = run(dryRun);
          expect(message, name).toContain(`cannot resolve ${settings} to a target: it is a link to ${target}: ${code}`);
          expect(message, name).not.toContain("create that file");
          expect(ok, name).toBe(false);
        }
      } finally {
        if (existsSync(join(home, "closed"))) chmodSync(join(home, "closed"), 0o700);
      }
    });
  }

  it("repinSessionStartHook: a settings link to a missing file", () => {
    symlinkSync(join(home, "missing.json"), settings);
    expectBrokenLink(repinSessionStartHook(home, harness));
  });

  it("repinSessionStartHook: the settings file is removed after the first look", () => {
    expect(installHook({ homeDir: home, harness, agentId: "bot", flairUrl }).ok).toBe(true);
    const stale = readFileSync(settings, "utf-8").replace(/(@tpsdev-ai\/flair-mcp@)[^\s'"\\]+/, "$10.0.1");
    writeFileSync(settings, stale);
    const result = repinSessionStartHook(home, harness, { afterPreObserve: () => unlinkSync(settings) });
    expect(result.message).toContain("held: the configured entry's type changed");
    expect(result.ok).toBe(false);
    expect(existsSync(settings)).toBe(false);
  });
});

it("flair hook status: a settings link to a missing file is named, exit 1", () => {
  symlinkSync(join(home, "missing.json"), settings);
  const cli = join(import.meta.dir, "..", "..", "src", "cli.ts");
  const result = spawnSync(process.execPath, [cli, "hook", "status"], {
    env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 20_000,
  });
  expect(result.stdout).toContain(
    `cannot resolve ${settings} to a target: it is a link to ${join(home, "missing.json")}, and no file can be reached there; create that file or remove the link`,
  );
  expect(result.stdout).not.toContain("not configured");
  expect(result.status).toBe(1);
}, 30_000);
