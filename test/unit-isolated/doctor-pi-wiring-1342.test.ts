/**
 * doctor-pi-wiring-1342.test.ts — the doctor client-integration loop runs the
 * pi wiring check instead of skipping the native-extension host.
 *
 * WHAT IT EXERCISES. A real `flair doctor` child process, isolated per case
 * (scratch HOME, dead --port), against pi's own settings file:
 *   (a) a wired `packages` entry renders a pass line naming the file and the
 *       pinned version;
 *   (b) an npm: pi-flair spec under `extensions` renders a failure line naming
 *       the file and the entry;
 *   (c) a detected, unwired pi renders an info line only — no failure or
 *       warning line, and the exit code is unchanged from a home with no pi;
 *   (d) `doctor --fix` moves the misplaced spec out of `extensions` into
 *       `packages`, counts the finding fixed, and a plain re-run reports no pi
 *       failure.
 *
 * The child is spawned with `PI_CODING_AGENT_DIR` removed from its environment
 * so pi's settings path resolves under the scratch HOME.
 */

import { describe, test, expect, afterAll, setDefaultTimeout } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { flairCliVersion } from "../../src/lib/mcp-spec.ts";
import { PI_FLAIR_PACKAGE } from "../../src/install/clients.ts";

const REPO = join(import.meta.dirname, "..", "..");
setDefaultTimeout(60_000);

const INSTALLED = flairCliVersion();
const PINNED_SPEC = `npm:${PI_FLAIR_PACKAGE}@${INSTALLED}`;

const homes: string[] = [];
afterAll(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const p = (srv.address() as { port: number }).port;
      srv.close(() => resolve(p));
    });
  });
}

function piSettingsPath(home: string): string {
  return join(home, ".pi", "agent", "settings.json");
}

function writePiSettings(home: string, config: unknown): void {
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(piSettingsPath(home), JSON.stringify(config, null, 2) + "\n");
}

function readPiSettings(home: string): Record<string, unknown> {
  return JSON.parse(readFileSync(piSettingsPath(home), "utf-8")) as Record<string, unknown>;
}

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), "flair-pi-wiring-home-"));
  homes.push(home);
  return home;
}

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

async function runDoctor(
  home: string,
  deadPort: number,
  args: string[] = [],
): Promise<{ out: string; status: number | null }> {
  const env: Record<string, string> = { ...process.env, HOME: home, FLAIR_URL: `http://127.0.0.1:${deadPort}` };
  delete env.PI_CODING_AGENT_DIR;
  const proc = Bun.spawn(
    ["bun", join(REPO, "src", "cli.ts"), "doctor", "--port", String(deadPort), ...args],
    { cwd: home, env, stdout: "pipe", stderr: "pipe", timeout: 20_000 },
  );
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const status = await proc.exited;
  return { out: stripAnsi(stdout + "\n" + stderr), status };
}

describe("doctor — pi wiring check", () => {
  test("(a) a wired packages entry renders a pass line naming the file and the pin", async () => {
    const home = makeHome();
    writePiSettings(home, { packages: [PINNED_SPEC] });
    const deadPort = await freePort();
    const { out } = await runDoctor(home, deadPort);
    expect(out).toContain("pi: wired in");
    expect(out).toContain(piSettingsPath(home));
    expect(out).toContain(INSTALLED);
    expect(out).not.toMatch(/✗ pi:/);
  }, 30_000);

  test("(b) an npm: pi-flair spec under extensions renders a failure line naming the file and the entry", async () => {
    const home = makeHome();
    writePiSettings(home, { extensions: [PINNED_SPEC] });
    const deadPort = await freePort();
    const { out } = await runDoctor(home, deadPort);
    expect(out).toMatch(/✗ pi:/);
    expect(out).toContain(PINNED_SPEC);
    expect(out).toContain(piSettingsPath(home));
    expect(out).toContain('under "extensions"');
  }, 30_000);

  test("(c) a detected but unwired pi renders an info line only, and does not raise the exit code", async () => {
    const home = makeHome();
    writePiSettings(home, { packages: [] });
    const baseline = makeHome(); // no pi settings at all
    const deadPort = await freePort();
    const [pi, base] = await Promise.all([
      runDoctor(home, deadPort),
      runDoctor(baseline, deadPort),
    ]);
    expect(pi.out).toContain("pi: detected but not wired");
    expect(pi.out).not.toMatch(/✗ pi:/);
    expect(pi.out).not.toMatch(/⚠ pi:/);
    expect(pi.status).toBe(base.status);
  }, 30_000);

  test("(d) doctor --fix moves the misplaced spec to packages, counts it fixed, and a re-run is clean", async () => {
    const home = makeHome();
    writePiSettings(home, { extensions: [PINNED_SPEC] });
    const deadPort = await freePort();
    const fixed = await runDoctor(home, deadPort, ["--fix", "--agent", "local"]);
    expect(fixed.out).toMatch(/\d+ fixed/);

    const after = readPiSettings(home);
    const packages = (after.packages ?? []) as unknown[];
    const extensions = (after.extensions ?? []) as unknown[];
    const sources = packages.map((e) => (typeof e === "string" ? e : (e as { source?: unknown }).source));
    expect(sources).toContain(PINNED_SPEC);
    expect(extensions.some((e) => typeof e === "string" && e.startsWith("npm:"))).toBe(false);

    const rerun = await runDoctor(home, deadPort);
    expect(rerun.out).not.toMatch(/✗ pi:/);
  }, 30_000);
});
