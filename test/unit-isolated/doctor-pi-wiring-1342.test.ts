/**
 * doctor-pi-wiring-1342.test.ts — the doctor pi branch: --fix scope, fixed
 * count, and display of the pi wiring check (flair#1342).
 *
 * WHAT IT EXERCISES. A real `flair doctor` child process, isolated per case
 * (scratch HOME, scratch project cwd, dead --port), against pi's own settings
 * file:
 *   (a) a wired `packages` entry renders a pass line naming the file and the
 *       pinned version;
 *   (b) an npm: pi-flair spec under `extensions` renders a failure line naming
 *       the entry and the file with the `(flair doctor --fix)` remedy;
 *   (c) a detected, unwired pi renders an info line only — no failure or
 *       warning line — with the baseline's issue count and exit code;
 *   (d) `doctor --fix` moves the misplaced spec out of `extensions` into
 *       `packages`, counts the finding fixed (one per spec removed from
 *       `extensions`), and a
 *       plain re-run reports no pi failure;
 *   (e) two misplaced specs (two pinned versions) are each counted — the
 *       fixed contribution is exactly 2, and no npm: entry is left behind;
 *   (f) a project-scope misplaced entry (user file wired) is named with a
 *       manual remedy, is never touched or counted by --fix, and the project
 *       file stays byte-identical;
 *   (g) `--fix --dry-run` prints the dry-run line naming the file and
 *       leaves the file byte-identical;
 *   (h) wired via an existing file-path `extensions` entry renders a pass line
 *       naming the path;
 *   (i) the same entry whose path does not exist renders a failure line
 *       naming the path;
 *   (i2) a file URL entry that does not resolve to a path renders a failure
 *       line and doctor still reaches its summary;
 *   (j) an entry carrying a control character is printed escaped, never raw;
 *   (k) a HELD spec (range, not pinned) reports ok-with-hold, moves nothing,
 *       counts no fix, and prints a warn icon;
 *   (l) with no --agent, no FLAIR_AGENT_ID and no keys, the refusal sentence
 *       names the missing identity and leaves the file byte-identical;
 *   (n) a settings file that exists but is not a JSON object renders an error
 *       line, no info line, and one issue;
 *   (n2) a directory at settings.json renders an error line with its read
 *       error code (EISDIR), not the JSON-object wording, and one issue;
 *   (o) the repair message is escaped line by line when it carries a control
 *       character; the check covers the lines the pi branch and the Keys
 *       section print, because other doctor lines (other detected clients,
 *       CLAUDE.md, launchd) print paths as they are and depend on the host;
 *   (p) a wiring found only in a project settings file renders an info line
 *       saying doctor does not check whether pi loads it, never a pass line;
 *   (q) an unreadable project file next to a wired user file names only that
 *       file as unchecked;
 *   (r) `--fix --dry-run` on a held spec says it would attempt the change and
 *       leaves the file byte-identical;
 *   (s) an unrecognized pi-flair package source (a git: source) gets the
 *       qualified info line.
 *
 * The pure helpers `countMisplacedPiFlairSpecs` and `piFixedFromReread` are
 * tested separately in test/unit/count-misplaced-pi-flair-specs.test.ts.
 *
 * The child is spawned with `PI_CODING_AGENT_DIR` and `FLAIR_AGENT_ID` removed
 * from its environment so pi's settings path resolves under the scratch HOME
 * and no identity is inherited from the parent shell.
 *
 * The child's PATH is sanitized: a scratch bin dir (first on PATH) holds
 * symlinks to the binaries the child needs (bun, plus node/npm/lsof/git when
 * they resolve), and every original PATH directory that holds a `pi` executable
 * is dropped — so the baseline (no settings file) detects no pi and the deltas
 * below are exactly the pi lines.
 */

import { describe, test, expect, afterAll, setDefaultTimeout } from "bun:test";
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { flairCliVersion } from "../../src/lib/mcp-spec.ts";
import { PI_FLAIR_PACKAGE } from "../../src/install/clients.ts";

const REPO = join(import.meta.dirname, "..", "..");
setDefaultTimeout(60_000);

const INSTALLED = flairCliVersion();
const PINNED_SPEC = `npm:${PI_FLAIR_PACKAGE}@${INSTALLED}`;
const RANGE_SPEC = `npm:${PI_FLAIR_PACKAGE}@^1.0.0`;
const OLDER_SPEC = `npm:${PI_FLAIR_PACKAGE}@0.60.0`;
const NEWER_SPEC = `npm:${PI_FLAIR_PACKAGE}@0.61.0`;

const homes: string[] = [];
const scratchDirs: string[] = [];
afterAll(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
  for (const d of scratchDirs.splice(0)) rmSync(d, { recursive: true, force: true });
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

function makeProjectDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "flair-pi-wiring-project-"));
  scratchDirs.push(dir);
  return dir;
}

function resolveBin(name: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(":").filter(Boolean)) {
    try {
      const p = join(dir, name);
      accessSync(p, constants.X_OK);
      return p;
    } catch {
      // keep looking
    }
  }
  return null;
}

function makeScratchBin(): string {
  const dir = mkdtempSync(join(tmpdir(), "flair-pi-wiring-bin-"));
  scratchDirs.push(dir);
  try {
    symlinkSync(process.execPath, join(dir, "bun"));
  } catch {
    // best-effort
  }
  for (const name of ["node", "npm", "lsof", "git"]) {
    const resolved = resolveBin(name);
    if (resolved) {
      try {
        symlinkSync(resolved, join(dir, name));
      } catch {
        // best-effort
      }
    }
  }
  return dir;
}

function sanitizedPath(scratchBin: string): string {
  const kept = (process.env.PATH ?? "")
    .split(":")
    .filter(Boolean)
    .filter((dir) => {
      try {
        accessSync(join(dir, "pi"), constants.X_OK);
        return false; // a directory holding pi is dropped entirely
      } catch {
        return true;
      }
    });
  return [scratchBin, ...kept].join(":");
}

function issueCount(out: string): number {
  const lines = out.split("\n").filter((l) => /issues? found/.test(l));
  const summary = lines[lines.length - 1];
  if (!summary) return -1;
  const m = summary.match(/(\d+) issues? found/);
  return m ? Number(m[1]) : -1;
}

function fixedCount(out: string): number {
  const lines = out.split("\n").filter((l) => /issues? found/.test(l));
  const summary = lines[lines.length - 1];
  if (!summary) return 0;
  const m = summary.match(/(\d+) fixed/);
  return m ? Number(m[1]) : 0;
}

function lineContaining(out: string, needle: string): string {
  return out.split("\n").find((l) => l.includes(needle)) ?? "";
}

let cachedPlainBaseline: { out: string; status: number | null } | null = null;
let cachedFixBaseline: { out: string; status: number | null } | null = null;

async function getPlainBaseline(): Promise<{ out: string; status: number | null }> {
  if (cachedPlainBaseline) return cachedPlainBaseline;
  const home = makeHome();
  const deadPort = await freePort();
  const r = await runDoctor(home, deadPort);
  expect(r.out).not.toMatch(/pi:/);
  cachedPlainBaseline = r;
  return r;
}

async function getFixBaseline(): Promise<{ out: string; status: number | null }> {
  if (cachedFixBaseline) return cachedFixBaseline;
  const home = makeHome();
  const deadPort = await freePort();
  const r = await runDoctor(home, deadPort, ["--fix", "--agent", "local"]);
  expect(r.out).not.toMatch(/pi:/);
  cachedFixBaseline = r;
  return r;
}

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

async function runDoctor(
  home: string,
  deadPort: number,
  args: string[] = [],
  cwd?: string,
): Promise<{ out: string; status: number | null }> {
  const scratchBin = makeScratchBin();
  const env: Record<string, string> = {
    ...process.env,
    HOME: home,
    PATH: sanitizedPath(scratchBin),
    FLAIR_URL: `http://127.0.0.1:${deadPort}`,
  };
  delete env.PI_CODING_AGENT_DIR;
  delete env.FLAIR_AGENT_ID;
  const proc = Bun.spawn(
    ["bun", join(REPO, "src", "cli.ts"), "doctor", "--port", String(deadPort), ...args],
    { cwd: cwd ?? home, env, stdout: "pipe", stderr: "pipe", timeout: 20_000 },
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
    expect(out).toContain("✓ pi: wired in");
    const line = lineContaining(out, "pi: wired in");
    expect(line).toContain(piSettingsPath(home));
    expect(line).toContain(INSTALLED);
    expect(out).not.toMatch(/✗ pi:/);
  }, 30_000);

  test("(b) an npm: pi-flair spec under extensions renders a failure line naming the entry, the file, and the remedy", async () => {
    const baseline = await getPlainBaseline();
    const home = makeHome();
    writePiSettings(home, { extensions: [PINNED_SPEC] });
    const deadPort = await freePort();
    const { out } = await runDoctor(home, deadPort);
    expect(out).toMatch(/✗ pi:/);
    expect(out).toContain(PINNED_SPEC);
    expect(out).toContain(piSettingsPath(home));
    expect(out).toContain('under "extensions"');
    expect(out).toContain("(flair doctor --fix)");
    expect(issueCount(out)).toBe(issueCount(baseline.out) + 1);
    expect(out).not.toContain("no recognized pi-flair");
  }, 30_000);

  test("(c) a detected but unwired pi renders an info line only, with the baseline's issue count and exit code", async () => {
    const baseline = await getPlainBaseline();
    const home = makeHome();
    writePiSettings(home, { packages: [] });
    const deadPort = await freePort();
    const { out, status } = await runDoctor(home, deadPort);
    expect(out).toContain("ℹ pi: detected; no recognized pi-flair npm package or file-path extension in checked settings — optional");
    expect(out).not.toMatch(/✗ pi:/);
    expect(out).not.toMatch(/⚠ pi:/);
    expect(issueCount(out)).toBe(issueCount(baseline.out));
    expect(status).toBe(baseline.status);
  }, 30_000);

  test("(d) doctor --fix moves the misplaced spec to packages, counts one fix, and a re-run is clean", async () => {
    const baseline = await getFixBaseline();
    const home = makeHome();
    writePiSettings(home, { extensions: [PINNED_SPEC] });
    const deadPort = await freePort();
    const fixed = await runDoctor(home, deadPort, ["--fix", "--agent", "local"]);
    expect(fixedCount(fixed.out) - fixedCount(baseline.out)).toBe(1);

    const after = readPiSettings(home);
    const packages = (after.packages ?? []) as unknown[];
    const extensions = (after.extensions ?? []) as unknown[];
    const sources = packages.map((e) => (typeof e === "string" ? e : (e as { source?: unknown }).source));
    expect(sources).toContain(PINNED_SPEC);
    expect(extensions.some((e) => typeof e === "string" && e.startsWith("npm:"))).toBe(false);

    const rerun = await runDoctor(home, deadPort);
    expect(rerun.out).not.toMatch(/✗ pi:/);
  }, 30_000);

  test("(e) two misplaced specs are each counted and no npm: entry is left behind", async () => {
    const baseline = await getFixBaseline();
    const home = makeHome();
    writePiSettings(home, { extensions: [OLDER_SPEC, NEWER_SPEC] });
    const deadPort = await freePort();
    const fixed = await runDoctor(home, deadPort, ["--fix", "--agent", "local"]);
    expect(fixedCount(fixed.out) - fixedCount(baseline.out)).toBe(2);

    const after = readPiSettings(home);
    const extensions = (after.extensions ?? []) as unknown[];
    expect(extensions.some((e) => typeof e === "string" && e.startsWith("npm:"))).toBe(false);
  }, 30_000);

  test("(f) a project-scope misplaced entry is named with a manual remedy and --fix leaves it byte-identical", async () => {
    const baseline = await getFixBaseline();
    const home = makeHome();
    writePiSettings(home, { packages: [PINNED_SPEC] });
    const project = makeProjectDir();
    mkdirSync(join(project, ".pi"), { recursive: true });
    const projectSettingsPath = join(project, ".pi", "settings.json");
    const projectRaw = JSON.stringify({ extensions: [PINNED_SPEC] }, null, 2) + "\n";
    writeFileSync(projectSettingsPath, projectRaw);
    const deadPort = await freePort();

    const plain = await runDoctor(home, deadPort, [], project);
    const failureLine = lineContaining(plain.out, 'move it to "packages"');
    expect(failureLine).toContain(projectSettingsPath);
    expect(failureLine).toContain('under "extensions"');
    expect(failureLine).not.toContain("--fix");

    const fixed = await runDoctor(home, deadPort, ["--fix", "--agent", "local"], project);
    expect(readFileSync(projectSettingsPath, "utf-8")).toBe(projectRaw);
    expect(fixedCount(fixed.out) - fixedCount(baseline.out)).toBe(0);
    expect(fixed.out).not.toContain("Would attempt to remove the pi-flair spec(s) under extensions");
  }, 30_000);

  test("(g) --fix --dry-run prints the dry-run line and leaves the file byte-identical", async () => {
    const home = makeHome();
    const raw = JSON.stringify({ extensions: [PINNED_SPEC] }, null, 2) + "\n";
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(piSettingsPath(home), raw);
    const deadPort = await freePort();
    const { out } = await runDoctor(home, deadPort, ["--fix", "--dry-run", "--agent", "local"]);
    expect(readFileSync(piSettingsPath(home), "utf-8")).toBe(raw);
    expect(out).toContain("Would attempt to remove the pi-flair spec(s) under extensions and write or refresh one packages entry in");
    expect(out).toContain(piSettingsPath(home));
  }, 30_000);

  test("(p) a wiring found only in a project settings file renders an info line, never a pass line", async () => {
    const home = makeHome();
    writePiSettings(home, { packages: [] });
    const project = makeProjectDir();
    mkdirSync(join(project, ".pi"), { recursive: true });
    const projectSettingsPath = join(project, ".pi", "settings.json");
    writeFileSync(projectSettingsPath, JSON.stringify({ packages: [PINNED_SPEC] }, null, 2) + "\n");
    const deadPort = await freePort();
    const { out } = await runDoctor(home, deadPort, [], project);
    const line = lineContaining(out, "pi: wired in");
    expect(line).toContain("ℹ pi: wired in");
    expect(line).toContain(projectSettingsPath);
    expect(line).toContain("doctor does not check whether pi loads it");
    expect(out).not.toContain("✓ pi:");
    expect(out).not.toMatch(/✗ pi:/);
  }, 30_000);

  test("(q) an unreadable project file next to a wired user file names only that file as unchecked", async () => {
    const home = makeHome();
    writePiSettings(home, { packages: [PINNED_SPEC] });
    const project = makeProjectDir();
    mkdirSync(join(project, ".pi"), { recursive: true });
    const projectSettingsPath = join(project, ".pi", "settings.json");
    writeFileSync(projectSettingsPath, "{not json");
    const deadPort = await freePort();
    const { out } = await runDoctor(home, deadPort, [], project);
    expect(lineContaining(out, "pi: wired in")).toContain(piSettingsPath(home));
    const line = lineContaining(out, "could not be read as a JSON object");
    expect(line).toContain(projectSettingsPath);
    expect(line).toContain("pi wiring in this file was not checked");
    expect(out).not.toContain("Flair's pi wiring was not checked");
  }, 30_000);

  test("(r) --fix --dry-run on a HELD spec says it would attempt the change and leaves the file byte-identical", async () => {
    const home = makeHome();
    const raw = JSON.stringify({ extensions: [RANGE_SPEC] }, null, 2) + "\n";
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(piSettingsPath(home), raw);
    const deadPort = await freePort();
    const { out } = await runDoctor(home, deadPort, ["--fix", "--dry-run", "--agent", "local"]);
    expect(readFileSync(piSettingsPath(home), "utf-8")).toBe(raw);
    expect(out).toContain("Would attempt to remove the pi-flair spec(s) under extensions");
    expect(out).not.toContain("Would remove the pi-flair spec(s)");
  }, 30_000);

  test("(s) an unrecognized pi-flair package source renders the qualified info line, never 'not wired' or 'no pi-flair entry'", async () => {
    const home = makeHome();
    writePiSettings(home, { packages: ["git:github.com/tpsdev-ai/pi-flair"] });
    const deadPort = await freePort();
    const { out } = await runDoctor(home, deadPort);
    const line = lineContaining(out, "pi: detected");
    expect(line).toContain("ℹ pi: detected; no recognized pi-flair npm package or file-path extension in checked settings — optional");
    expect(out).not.toContain("pi: detected but not wired");
    expect(out).not.toContain("no pi-flair entry");
    expect(out).not.toContain("✓ pi:");
  }, 30_000);

  test("(h) wired via an existing file-path extensions entry renders a pass line naming the path", async () => {
    const home = makeHome();
    const extPath = join(home, "pi-flair", "index.js");
    mkdirSync(join(home, "pi-flair"), { recursive: true });
    writeFileSync(extPath, "// stub\n");
    writePiSettings(home, { extensions: [extPath] });
    const deadPort = await freePort();
    const { out } = await runDoctor(home, deadPort);
    expect(out).toContain("✓ pi: wired in");
    expect(out).toContain(extPath);
    expect(out).not.toMatch(/✗ pi:/);
  }, 30_000);

  test("(i) the same entry whose path does not exist renders a failure line naming the path", async () => {
    const baseline = await getPlainBaseline();
    const home = makeHome();
    const extPath = join(home, "pi-flair", "index.js"); // NOT created
    writePiSettings(home, { extensions: [extPath] });
    const deadPort = await freePort();
    const { out } = await runDoctor(home, deadPort);
    expect(out).toMatch(/✗ pi:/);
    expect(out).toContain(extPath);
    expect(out).toContain("does not exist");
    expect(issueCount(out)).toBe(issueCount(baseline.out) + 1);
  }, 30_000);

  test("(i2) a file URL entry that does not resolve to a path renders a failure line and doctor still reaches its summary", async () => {
    const baseline = await getPlainBaseline();
    const home = makeHome();
    // An encoded "/" makes fileURLToPath throw under Node and Bun alike; the
    // entry names pi-flair so doctor reads it as pi's extension-path wiring.
    const entry = `file://${join(home, "pi-flair%2Fdist", "index.js")}`;
    writePiSettings(home, { extensions: [entry] });
    const deadPort = await freePort();
    const { out } = await runDoctor(home, deadPort);
    expect(lineContaining(out, "pi: wired via")).toContain("not a valid file path");
    expect(issueCount(out)).toBe(issueCount(baseline.out) + 1);
  }, 30_000);

  test("(j) an entry carrying a control character is printed escaped, never raw", async () => {
    const home = makeHome();
    const entry = `npm:${PI_FLAIR_PACKAGE}@1.0.0\u001b`;
    writePiSettings(home, { extensions: [entry] });
    const deadPort = await freePort();
    const { out } = await runDoctor(home, deadPort);
    expect(out).toContain("\\u{1b}");
    expect(out).not.toContain("\u001b");
  }, 30_000);

  test("(k) a HELD spec reports ok-with-hold, moves nothing, and counts no fix", async () => {
    const baseline = await getFixBaseline();
    const home = makeHome();
    const raw = JSON.stringify({ extensions: [RANGE_SPEC] }, null, 2) + "\n";
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(piSettingsPath(home), raw);
    const deadPort = await freePort();
    const fixed = await runDoctor(home, deadPort, ["--fix", "--agent", "local"]);
    expect(readFileSync(piSettingsPath(home), "utf-8")).toBe(raw);
    expect(fixedCount(fixed.out) - fixedCount(baseline.out)).toBe(0);
    const holdLine = lineContaining(fixed.out, "holding");
    expect(holdLine).toContain("⚠");
    expect(holdLine).not.toContain("✓");
  }, 30_000);

  test("(n) a settings file that exists but is not a JSON object renders an error line, no info line, and one issue", async () => {
    const baseline = await getPlainBaseline();
    const home = makeHome();
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(piSettingsPath(home), "{not json");
    const deadPort = await freePort();
    const { out } = await runDoctor(home, deadPort);
    const line = lineContaining(out, "could not be read as a JSON object");
    expect(line).toContain(piSettingsPath(home));
    expect(issueCount(out)).toBe(issueCount(baseline.out) + 1);
    expect(out).not.toContain("no recognized pi-flair");
    expect(line).toContain("pi wiring in this file was not checked");
  }, 30_000);

  test("(n2) a directory at settings.json renders the read error with its code, never the JSON-object wording, and one issue", async () => {
    const baseline = await getPlainBaseline();
    const home = makeHome();
    mkdirSync(piSettingsPath(home), { recursive: true });
    const deadPort = await freePort();
    const { out } = await runDoctor(home, deadPort);
    const line = lineContaining(out, piSettingsPath(home));
    expect(line).toContain("✗ pi:");
    expect(line).toContain("could not be read (EISDIR); pi wiring in this file was not checked");
    expect(line).not.toContain("could not be read as a JSON object");
    expect(out).not.toContain("could not be read as a JSON object");
    expect(out).not.toContain("no recognized pi-flair");
    expect(issueCount(out)).toBe(issueCount(baseline.out) + 1);
  }, 30_000);

  test("(o) the repair message is escaped line by line when it carries a control character", async () => {
    const home = mkdtempSync(join(tmpdir(), "flair-pi-wiring-home-\x07-"));
    homes.push(home);
    writePiSettings(home, { extensions: [PINNED_SPEC] });
    // A stale lock file makes the critical section refuse; the refusal message
    // names the lock path, which carries the control character from the HOME dir.
    writeFileSync(join(home, ".pi", "agent", "settings.json.lock"), "");
    const deadPort = await freePort();
    const { out } = await runDoctor(home, deadPort, ["--fix", "--agent", "local"]);
    expect(out).toContain("\\u{07}");
    const checked = out
      .split("\n")
      .filter((l) => l.includes("pi:") || l.includes(join(".pi", "agent")) || /\bKeys?\b/.test(l) || l.includes(join(".flair", "keys")));
    expect(checked.some((l) => l.includes(join(".pi", "agent", "settings.json.lock")))).toBe(true);
    for (const l of checked) expect(l).not.toContain("\x07");
    // The message keeps its template line breaks: the warning, the "Add this to"
    // line and the JSON snippet print on separate lines.
    const lines = out.split("\n");
    const start = lines.findIndex((l) => l.includes("pi: manual wiring needed"));
    expect(start).toBeGreaterThanOrEqual(0);
    expect(lines[start + 1]?.trimStart().startsWith("Add this to ")).toBe(true);
    expect(lines.slice(start + 2).some((l) => l.trim().replace(/,$/, "") === JSON.stringify(PINNED_SPEC))).toBe(true);
  }, 30_000);

  test("(l) with no identity, the refusal sentence is printed and the file stays byte-identical", async () => {
    const home = makeHome();
    const raw = JSON.stringify({ extensions: [PINNED_SPEC] }, null, 2) + "\n";
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(piSettingsPath(home), raw);
    const deadPort = await freePort();
    const { out } = await runDoctor(home, deadPort, ["--fix"]);
    expect(out).toContain("Cannot auto-fix pi: no single agent identity resolved — pass --agent <id>");
    expect(readFileSync(piSettingsPath(home), "utf-8")).toBe(raw);
  }, 30_000);
});
