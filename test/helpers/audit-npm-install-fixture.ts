// Shared fixture for the root npm-install binding tests (flair#3222): a fixture
// repo with the seven consumer-install prefixes, stand-in npm/bun audit tools,
// and an allowlist history the gate can read.
import { pinFixtureHistory } from "./audit-history.ts";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

export const REPO_ROOT = join(import.meta.dir, "..", "..");
export const ALLOWLIST = JSON.parse(
  readFileSync(join(REPO_ROOT, ".github", "audit-allowlist.json"), "utf8"),
);
/** The repository's bun.lock, which a fixture repo gets unless a case writes its own. */
export const REPO_BUN_LOCK = readFileSync(join(REPO_ROOT, "bun.lock"), "utf8");
export const CONSUMER_INPUTS = [
  { flag: "--npm-install-prefix", source: "npm-install", pkg: "@tpsdev-ai/flair", dir: "." },
  { flag: "--adk-npm-install-prefix", source: "npm-install-adk", pkg: "@tpsdev-ai/adk-flair", dir: "packages/adk-flair-js" },
  { flag: "--mcp-npm-install-prefix", source: "npm-install-mcp", pkg: "@tpsdev-ai/flair-mcp", dir: "packages/flair-mcp" },
  { flag: "--openclaw-npm-install-prefix", source: "npm-install-openclaw", pkg: "@tpsdev-ai/openclaw-flair", dir: "packages/openclaw-flair" },
  { flag: "--pi-npm-install-prefix", source: "npm-install-pi", pkg: "@tpsdev-ai/pi-flair", dir: "packages/pi-flair" },
  { flag: "--n8n-npm-install-prefix", source: "npm-install-n8n", pkg: "@tpsdev-ai/n8n-nodes-flair", dir: "packages/n8n-nodes-flair" },
  { flag: "--bench-npm-install-prefix", source: "npm-install-bench", pkg: "@tpsdev-ai/flair-bench", dir: "packages/flair-bench" },
] as const;
const FIXTURE_VERSION = "1.0.0";

export function readJson(path: string, fallback: Record<string, any>): Record<string, any> {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

/** Writes minimal fixture data shaped like the install record an npm install of the packed tarball produces in `prefix`. */
export function writeInstallRecord(prefix: string, pkg: string, version = FIXTURE_VERSION) {
  const dir = join(prefix, "node_modules", pkg);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ ...readJson(join(dir, "package.json"), {}), name: pkg, version }));
  const tgz = `file:../packed/${pkg.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;
  const consumer = readJson(join(prefix, "package.json"), { name: "consumer", version: "1.0.0" });
  writeFileSync(join(prefix, "package.json"), JSON.stringify({ ...consumer, dependencies: { ...consumer.dependencies, [pkg]: tgz } }));
  const lock = readJson(join(prefix, "package-lock.json"), { lockfileVersion: 3 });
  const packages = lock.packages ?? {};
  packages[""] = { ...packages[""], dependencies: { ...packages[""]?.dependencies, [pkg]: tgz } };
  packages[`node_modules/${pkg}`] = { ...packages[`node_modules/${pkg}`], version, resolved: tgz };
  writeFileSync(join(prefix, "package-lock.json"), JSON.stringify({ ...lock, packages }));
}

/** Makes `root` the packed workspace for every input and writes each input's minimal install-record fixture data. */
export function writeIdentities(root: string, prefixOf: (source: string) => string) {
  for (const input of CONSUMER_INPUTS) {
    mkdirSync(join(root, input.dir), { recursive: true });
    const manifest = join(root, input.dir, "package.json");
    writeFileSync(manifest, JSON.stringify({ ...readJson(manifest, {}), name: input.pkg, version: FIXTURE_VERSION }));
    writeInstallRecord(prefixOf(input.source), input.pkg);
  }
}

/** Sets the same `dependencies` on the packed manifest, the installed manifest and its lock row. */
export function declareDependencies(
  root: string,
  input: (typeof CONSUMER_INPUTS)[number],
  prefix: string,
  deps: Record<string, string>,
) {
  for (const path of [join(root, input.dir, "package.json"), join(prefix, "node_modules", input.pkg, "package.json")]) {
    writeFileSync(path, JSON.stringify({ ...readJson(path, {}), dependencies: deps }));
  }
  const lockPath = join(prefix, "package-lock.json");
  const lock = readJson(lockPath, {});
  lock.packages[`node_modules/${input.pkg}`] = { ...lock.packages[`node_modules/${input.pkg}`], dependencies: deps };
  writeFileSync(lockPath, JSON.stringify(lock));
}

export function commitAllowlistHistory(root: string, date: string) {
  mkdirSync(join(root, "tmp"), { recursive: true });
  mkdirSync(join(root, "home"), { recursive: true });
  const env = {
    ...process.env,
    HOME: join(root, "home"),
    TMPDIR: join(root, "tmp"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
  };
  for (const args of [["init", "-q"], ["add", ".github/audit-allowlist.json"], ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", "commit", "--no-verify", "-q", "-m", "fixture allowlist"]]) {
    const res = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", timeout: 20_000, env });
    if (res.status !== 0) throw new Error(`fixture git ${args[0]} failed (${res.status}): ${res.stderr}`);
  }
  pinFixtureHistory(root);
}

export const pkg = (name: string, version: string, deps: string[] = []) =>
  ({ name, version, dependencies: Object.fromEntries(deps.map((d) => [d, "*"])) });

/** Writes each tree node's manifest and its package-lock row as minimal fixture data shaped like npm's records. */
export function writeTree(prefix: string, rows: [string, Record<string, unknown>][]) {
  const lockPath = join(prefix, "package-lock.json");
  const lock = readJson(lockPath, { lockfileVersion: 3 });
  lock.packages = lock.packages ?? {};
  for (const [node, manifest] of rows) {
    mkdirSync(join(prefix, node), { recursive: true });
    writeFileSync(join(prefix, node, "package.json"), JSON.stringify(manifest));
    lock.packages[node] = {
      ...lock.packages[node],
      version: (manifest as { version?: string }).version,
      dependencies: (manifest as { dependencies?: Record<string, string> }).dependencies,
    };
  }
  writeFileSync(lockPath, JSON.stringify(lock));
}

export interface GateOptions {
  entries: object[];
  bun?: Record<string, object[]>;
  npm?: Record<string, object>;
  deps?: Record<string, Record<string, string>>;
  trees?: Record<string, [string, Record<string, unknown>][]>;
  today?: string;
  historyDate?: string;
  /** Runs after the fixture is written, for the negative cases' damage. */
  after?: (root: string, prefixes: Record<string, string>) => void;
  /** The fixture's bun.lock text (default: the repository's); null writes none. */
  lock?: string | null;
  /** The allowlist file's raw text, in place of one built from `entries`. */
  allowlistText?: string;
  /** The gate's working directory (default: the test's). */
  cwd?: (root: string) => string;
}

/** The runtime the gate runs under: AUDIT_GATE_FIXTURE_RUNTIME when set, else the test's own. */
const GATE_RUNTIME = process.env.AUDIT_GATE_FIXTURE_RUNTIME || process.execPath;

/** Runs the gate over a fixture repo; returns the spawn result. */
export function runGate(opts: GateOptions) {
  const root = mkdtempSync(join(tmpdir(), "flair-npm-install-"));
  try {
    for (const dir of ["scripts", ".github", "bin", "home", "tmp"]) mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(
      join(root, ".github/audit-allowlist.json"),
      opts.allowlistText ?? JSON.stringify({ policy: ALLOWLIST.policy, entries: opts.entries }),
    );
    commitAllowlistHistory(root, opts.historyDate ?? "2026-12-02T12:00:00Z");
    if (opts.lock !== null) writeFileSync(join(root, "bun.lock"), opts.lock ?? REPO_BUN_LOCK);
    const prefixes: Record<string, string> = Object.fromEntries(
      CONSUMER_INPUTS.map(({ source }) => [source, join(root, `prefix-${source}`)]),
    );
    writeIdentities(root, (s) => prefixes[s]!);
    for (const [source, deps] of Object.entries(opts.deps ?? {})) {
      declareDependencies(root, CONSUMER_INPUTS.find((i) => i.source === source)!, prefixes[source]!, deps);
    }
    for (const [source, rows] of Object.entries(opts.trees ?? {})) writeTree(prefixes[source]!, rows);
    const empty = JSON.stringify({ vulnerabilities: {} });
    const cases = Object.entries(opts.npm ?? {})
      .map(([s, body]) => `  */prefix-${s}) printf '%s\\n' '${JSON.stringify(body)}' ;;\n`)
      .join("");
    writeFileSync(join(root, "bin/npm"), `#!/bin/sh\ncase "$PWD" in\n${cases}  *) printf '%s\\n' '${empty}' ;;\nesac\n`);
    writeFileSync(join(root, "bin/bun"), `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(opts.bun ?? {})}'\n`);
    chmodSync(join(root, "bin/npm"), 0o755);
    chmodSync(join(root, "bin/bun"), 0o755);
    writeFileSync(join(root, "offline.mjs"), "globalThis.fetch = async () => { throw new Error('fixture offline'); };\n");
    opts.after?.(root, prefixes);
    return spawnSync(GATE_RUNTIME, [
      "--import", join(root, "offline.mjs"), join(root, "scripts/audit-gate.mjs"),
      ...CONSUMER_INPUTS.flatMap((i) => [i.flag, prefixes[i.source]!]),
    ], {
      encoding: "utf8",
      timeout: 30_000,
      cwd: opts.cwd?.(root),
      env: {
        ...process.env,
        PATH: `${join(root, "bin")}:${process.env.PATH}`,
        HOME: join(root, "home"),
        TMPDIR: join(root, "tmp"),
        AUDIT_GATE_TODAY: opts.today ?? "2026-12-02",
      },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** The gate's one-line outcome, for a failure message. */
export const summary = (res: ReturnType<typeof runGate>) =>
  (res.stdout.match(/PASS —.*|problem\(s\) block this build|blocking:.*/g) ?? []).join(" | ");
