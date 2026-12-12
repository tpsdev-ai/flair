// daemon-identity-boot.test.ts — flair#3370 slice 2b, isolated.
//
// A worker import records no publication; a main-thread re-evaluation publishes
// once. The adapter reads the entry's Harper package, and a refused publication
// leaves the previous sidecar bytes in place.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { createContext, runInContext } from "node:vm";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { harperWarning, readHarperRuntimeIdentity } from "../../src/lib/harper-runtime-identity.ts";
import type {
  PublishDaemonIdentityOptions,
} from "../../src/daemon-identity-boot.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const BOOT_SRC = join(REPO_ROOT, "src", "daemon-identity-boot.ts");
const WORKER_FIXTURE = join(import.meta.dir, "..", "fixtures", "daemon-identity-boot-3370", "boot-import-worker.mjs");
const REIMPORT_PROBE = join(import.meta.dir, "..", "fixtures", "daemon-identity-boot-3370", "reimport-probe.ts");

let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "flair-3370-boot-"));
});

afterEach(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

function identityFor(root: string, port = 45678) {
  return { root, port, flairVersion: "0.0.0-fixture", harperVersion: "5.3.6" };
}

async function bootModule(): Promise<typeof import("../../src/daemon-identity-boot.ts")> {
  return import("../../src/daemon-identity-boot.ts");
}

function forgetPublication(symbol: symbol): void {
  delete (process as unknown as Record<symbol, unknown>)[symbol];
}

interface VmShared {
  reads: number;
  attempts: number;
  refuse: boolean;
}

/** Evaluate the boot module's body in a fresh JS global that shares this process. */
function evaluateBootInFreshGlobal(shared: VmShared): void {
  const transpiled = new Bun.Transpiler({ loader: "ts" }).transformSync(readFileSync(BOOT_SRC, "utf-8"));
  const body = transpiled
    .replace(/^import[\s\S]*?;\s*$/gm, "")
    .replace(/^export /gm, "");
  const prologue = [
    "const isMainThread = true;",
    "function formatThrown(err) { try { return String(err); } catch { return 'unknown error'; } }",
    "function harperWarning() {}",
    "function readHarperRuntimeIdentity() {",
    "  shared.reads += 1;",
    '  return { root: "/vm-root", port: 45678, flairVersion: "0.0.0-fixture", harperVersion: "5.3.6" };',
    "}",
    "function publishDaemonSidecar() {",
    "  shared.attempts += 1;",
    '  return shared.refuse ? { published: false, stage: "pidfile", reason: "refused" } : { published: true };',
    "}",
  ].join("\n");
  const context = createContext({ process, shared });
  runInContext(`${prologue}\n${body}`, context, { filename: "daemon-identity-boot.vm.js" });
}

function runWorker(): Promise<boolean> {
  return new Promise((resolveResult, reject) => {
    process.env.BOOT_MODULE_URL = pathToFileURL(BOOT_SRC).href;
    const worker = new Worker(pathToFileURL(WORKER_FIXTURE));
    const timer = setTimeout(() => {
      void worker.terminate();
      reject(new Error("boot-import worker did not answer within 20s"));
    }, 20_000);
    worker.once("message", (message) => {
      clearTimeout(timer);
      void worker.terminate();
      resolveResult(message === true);
    });
    worker.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe("daemon identity boot", () => {
  test("a worker import records no publication", async () => {
    const marked = await runWorker();
    expect(marked).toBe(false);
  }, 30_000);

  test("a main-thread re-import publishes only once", async () => {
    const root = join(scratch, "data");
    const probe = Bun.spawn([process.execPath, "test", `./${relative(REPO_ROOT, REIMPORT_PROBE)}`], {
      cwd: REPO_ROOT,
      env: { ...process.env, PROBE_ROOT: root, PROBE_DIR: join(scratch, "probe"), PROBE_REPO: REPO_ROOT },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(probe.stdout).text(),
      new Response(probe.stderr).text(),
      probe.exited,
    ]);
    expect(stderr, stderr).not.toContain("(fail)");
    expect(stdout, stderr).toContain("PROBE_OK");
    expect(code, stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(root, "flair-daemon.json"), "utf-8")).port).toBe(45678);
  }, 90_000);

  test("two vm scopes in one process publish once", () => {
    const symbol = Symbol.for("flair.daemonIdentityBoot.published");
    forgetPublication(symbol);
    try {
      const shared: VmShared = { reads: 0, attempts: 0, refuse: false };
      evaluateBootInFreshGlobal(shared);
      evaluateBootInFreshGlobal(shared);
      expect(shared.reads).toBe(1);
      expect(shared.attempts).toBe(1);
    } finally {
      forgetPublication(symbol);
    }
  }, 30_000);

  test("a refused first attempt stays a single attempt across vm scopes", () => {
    const symbol = Symbol.for("flair.daemonIdentityBoot.published");
    forgetPublication(symbol);
    try {
      const shared: VmShared = { reads: 0, attempts: 0, refuse: true };
      evaluateBootInFreshGlobal(shared);
      evaluateBootInFreshGlobal(shared);
      expect(shared.reads).toBe(1);
      expect(shared.attempts).toBe(1);
    } finally {
      forgetPublication(symbol);
    }
  }, 30_000);
});

async function directPublish(
  identity: ReturnType<typeof identityFor>,
  options: PublishDaemonIdentityOptions = {},
): Promise<{ published: boolean; warnings: string[]; thrown: unknown }> {
  const boot = await bootModule();
  forgetPublication(boot.DAEMON_IDENTITY_BOOT_SYMBOL);
  const warnings: string[] = [];
  let thrown: unknown = null;
  let published = false;
  try {
    published = boot.publishDaemonIdentityOnce({
      readIdentity: () => identity,
      warn: (message) => warnings.push(message),
      ...options,
    });
  } catch (err) {
    thrown = err;
  }
  return { published, warnings, thrown };
}

describe("publication through the real primitive", () => {
  test("a safe root with an agreeing hdb.pid publishes this process", async () => {
    const root = join(scratch, "data");
    mkdirSync(root, { recursive: true });
    chmodSync(root, 0o700);
    writeFileSync(join(root, "hdb.pid"), String(process.pid));

    const outcome = await directPublish(identityFor(root, 45679));
    expect(outcome).toEqual({ published: true, warnings: [], thrown: null });
    const record = JSON.parse(readFileSync(join(root, "flair-daemon.json"), "utf-8"));
    expect(record.pid).toBe(process.pid);
    expect(record.port).toBe(45679);
    expect(record.flairVersion).toBe("0.0.0-fixture");
  }, 30_000);

  test("a disagreeing hdb.pid warns and keeps the previous bytes", async () => {
    const root = join(scratch, "data");
    mkdirSync(root, { recursive: true });
    chmodSync(root, 0o700);
    writeFileSync(join(root, "hdb.pid"), String(process.pid + 1));
    const previous = '{"pid":1,"startTimeMs":1,"port":1,"flairVersion":"before"}\n';
    writeFileSync(join(root, "flair-daemon.json"), previous);

    const outcome = await directPublish(identityFor(root));
    expect(outcome.published).toBe(false);
    expect(outcome.thrown).toBeNull();
    expect(outcome.warnings.length).toBe(1);
    expect(outcome.warnings[0]).toContain("(pidfile)");
    expect(outcome.warnings[0]).toContain("names process");
    expect(readFileSync(join(root, "flair-daemon.json"), "utf-8")).toBe(previous);
  }, 30_000);

  test("an unsafe data directory warns and keeps the previous bytes", async () => {
    const root = join(scratch, "data");
    mkdirSync(root, { recursive: true });
    chmodSync(root, 0o700);
    writeFileSync(join(root, "hdb.pid"), String(process.pid));
    const previous = '{"pid":2}\n';
    writeFileSync(join(root, "flair-daemon.json"), previous);
    chmodSync(root, 0o777);

    const outcome = await directPublish(identityFor(root));
    expect(outcome.published).toBe(false);
    expect(outcome.warnings.length).toBe(1);
    expect(outcome.warnings[0]).toContain("(data-dir)");
    expect(outcome.warnings[0]).toContain("group- or world-writable");
    expect(readFileSync(join(root, "flair-daemon.json"), "utf-8")).toBe(previous);
  }, 30_000);

  test("a missing hdb.pid warns and keeps the previous bytes", async () => {
    const root = join(scratch, "data");
    mkdirSync(root, { recursive: true });
    chmodSync(root, 0o700);
    const previous = '{"pid":3}\n';
    writeFileSync(join(root, "flair-daemon.json"), previous);

    const outcome = await directPublish(identityFor(root));
    expect(outcome.published).toBe(false);
    expect(outcome.warnings.length).toBe(1);
    expect(outcome.warnings[0]).toContain("(pidfile)");
    expect(outcome.warnings[0]).toContain("could not read");
    expect(readFileSync(join(root, "flair-daemon.json"), "utf-8")).toBe(previous);
  }, 30_000);

  test("a throwing warning path leaks nothing", async () => {
    const root = join(scratch, "data");
    mkdirSync(root, { recursive: true });
    chmodSync(root, 0o700);

    const outcome = await directPublish(identityFor(root), {
      warn: () => {
        throw new Error("warning sink is broken");
      },
    });
    expect(outcome.published).toBe(false);
    expect(outcome.thrown).toBeNull();
  }, 30_000);

  test("a throwing identity read returns no publication and one warning", async () => {
    const outcome = await directPublish(identityFor(join(scratch, "data")), {
      readIdentity: () => {
        throw new Error("identity read is broken");
      },
    });
    expect(outcome.published).toBe(false);
    expect(outcome.thrown).toBeNull();
    expect(outcome.warnings.length).toBe(1);
    expect(outcome.warnings[0]).toContain("publication failed");
  }, 30_000);

  test("a thrown null-prototype object is formatted without throwing", async () => {
    const outcome = await directPublish(identityFor(join(scratch, "data")), {
      readIdentity: () => {
        throw Object.create(null);
      },
    });
    expect(outcome.thrown).toBeNull();
    expect(outcome.warnings.length).toBe(1);
    expect(outcome.warnings[0]).toContain("unknown error");
  }, 30_000);

  test("an error whose message getter throws is formatted without throwing", async () => {
    const err = new Error("hidden");
    Object.defineProperty(err, "message", {
      get() {
        throw new Error("getter");
      },
    });
    const outcome = await directPublish(identityFor(join(scratch, "data")), {
      readIdentity: () => {
        throw err;
      },
    });
    expect(outcome.thrown).toBeNull();
    expect(outcome.warnings.length).toBe(1);
    expect(outcome.warnings[0]).toContain("publication failed");
  }, 30_000);
});

// ─── adapter pin ────────────────────────────────────────────────────────────

interface FixtureHost {
  entryPath: string;
  flairPackageJsonPath: string;
  environmentManagerPath: string;
  root: string;
  harperDir: string;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

function fixtureHost(options: { harperVersion?: string; pin?: string; root?: string } = {}): FixtureHost {
  const base = join(scratch, "host");
  const harperDir = join(base, "node_modules", "harper");
  const entryPath = join(harperDir, "dist", "bin", "harper.js");
  const environmentManagerPath = join(harperDir, "dist", "utility", "environment", "environmentManager.js");
  writeJson(join(harperDir, "package.json"), {
    name: "harper",
    version: options.harperVersion ?? "5.3.6",
    bin: { harper: "./dist/bin/harper.js" },
  });
  mkdirSync(join(entryPath, ".."), { recursive: true });
  writeFileSync(entryPath, "// fixture entry\n");
  mkdirSync(join(environmentManagerPath, ".."), { recursive: true });
  writeFileSync(
    environmentManagerPath,
    'exports.get = (name) => (name === "ROOTPATH" ? "/loaded-copy-must-not-be-used" : "127.0.0.1:12345");\n',
  );

  const flairPackageJsonPath = join(base, "flair", "package.json");
  writeJson(flairPackageJsonPath, {
    name: "@tpsdev-ai/flair",
    version: "9.9.9",
    dependencies: { harper: options.pin ?? "5.3.6" },
  });

  return {
    entryPath,
    flairPackageJsonPath,
    environmentManagerPath,
    root: options.root ?? join(scratch, "root"),
    harperDir,
  };
}

function readFixtureIdentity(
  host: FixtureHost,
  values: Record<string, unknown>,
  cacheEntries?: Record<string, { exports: unknown }>,
): { identity: any; warnings: string[] } {
  const warnings: string[] = [];
  const cache = cacheEntries ?? {
    [realpathSync(host.environmentManagerPath)]: {
      exports: {
        get: (name: string) => values[name],
      },
    },
  };
  const identity = readHarperRuntimeIdentity({
    entryPath: host.entryPath,
    flairPackageJsonPath: host.flairPackageJsonPath,
    requireCache: cache,
    warn: (message) => warnings.push(message),
  });
  return { identity, warnings };
}

describe("running-host adapter", () => {
  test("reads the host's root and host-qualified configured port, not ambient values", () => {
    const host = fixtureHost();
    const ambientRoot = process.env.ROOTPATH;
    const ambientPort = process.env.HTTP_PORT;
    process.env.ROOTPATH = join(scratch, "ambient-root");
    process.env.HTTP_PORT = "9999";
    try {
      const { identity, warnings } = readFixtureIdentity(host, {
        ROOTPATH: host.root,
        http_port: "127.0.0.1:47001",
      });
      expect(warnings).toEqual([]);
      expect(identity.root).toBe(host.root);
      expect(identity.port).toBe(47001);
      expect(identity.flairVersion).toBe("9.9.9");
      expect(identity.harperVersion).toBe("5.3.6");
    } finally {
      if (ambientRoot === undefined) delete process.env.ROOTPATH;
      else process.env.ROOTPATH = ambientRoot;
      if (ambientPort === undefined) delete process.env.HTTP_PORT;
      else process.env.HTTP_PORT = ambientPort;
    }
  });

  test("a configured port that names a Unix socket warns and does not publish", async () => {
    const host = fixtureHost();
    mkdirSync(host.root, { recursive: true });
    chmodSync(host.root, 0o700);
    const previous = '{"pid":9}\n';
    writeFileSync(join(host.root, "flair-daemon.json"), previous);
    const warnings: string[] = [];
    const outcome = await directPublish(identityFor(host.root), {
      readIdentity: () => readHarperRuntimeIdentity({
        entryPath: host.entryPath,
        flairPackageJsonPath: host.flairPackageJsonPath,
        requireCache: {
          [realpathSync(host.environmentManagerPath)]: {
            exports: { get: (name: string) => (name === "ROOTPATH" ? host.root : "/tmp/example.sock:47001") },
          },
        },
        warn: (message) => warnings.push(message),
      }),
    });
    expect(outcome.published).toBe(false);
    expect(outcome.thrown).toBeNull();
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("Unix domain socket");
    expect(readFileSync(join(host.root, "flair-daemon.json"), "utf-8")).toBe(previous);
  }, 30_000);

  test("an IPv6-qualified configured port publishes", () => {
    const host = fixtureHost();
    const { identity, warnings } = readFixtureIdentity(host, {
      ROOTPATH: host.root,
      http_port: "[::1]:47004",
    });
    expect(warnings).toEqual([]);
    expect(identity.port).toBe(47004);
  });

  test("a different loaded host version than the Flair pin warns and skips", () => {
    const host = fixtureHost({ harperVersion: "5.3.5", pin: "5.3.6" });
    const { identity, warnings } = readFixtureIdentity(host, {
      ROOTPATH: host.root,
      http_port: "127.0.0.1:47002",
    });
    expect(identity).toBeNull();
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("does not match the version 5.3.6");
  });

  test("a corrupt nearer package.json refuses instead of climbing", () => {
    const host = fixtureHost();
    mkdirSync(join(host.harperDir, "dist", "bin"), { recursive: true });
    writeFileSync(join(host.harperDir, "dist", "bin", "package.json"), "{ not json");
    const { identity, warnings } = readFixtureIdentity(host, {
      ROOTPATH: host.root,
      http_port: "127.0.0.1:47005",
    });
    expect(identity).toBeNull();
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("unreadable");
  });

  test("a Harper package without a usable bin declaration refuses", () => {
    const host = fixtureHost();
    writeJson(join(host.harperDir, "package.json"), { name: "harper", version: "5.3.6", bin: { harper: false } });
    const { identity, warnings } = readFixtureIdentity(host, {
      ROOTPATH: host.root,
      http_port: "127.0.0.1:47006",
    });
    expect(identity).toBeNull();
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("bin declaration");
  });

  test("an empty Harper version refuses", () => {
    const host = fixtureHost();
    writeJson(join(host.harperDir, "package.json"), { name: "harper", version: "", bin: { harper: "./dist/bin/harper.js" } });
    const { identity, warnings } = readFixtureIdentity(host, {
      ROOTPATH: host.root,
      http_port: "127.0.0.1:47007",
    });
    expect(identity).toBeNull();
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("no version");
  });

  test("an empty Flair pin refuses", () => {
    const host = fixtureHost({ pin: "" });
    const { identity, warnings } = readFixtureIdentity(host, {
      ROOTPATH: host.root,
      http_port: "127.0.0.1:47008",
    });
    expect(identity).toBeNull();
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("does not match the version");
  });

  test("a runtime that is not already loaded warns and skips", () => {
    const host = fixtureHost();
    const { identity, warnings } = readFixtureIdentity(host, {}, {});
    expect(identity).toBeNull();
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("has not loaded its environment manager");
  });

  test("an entry outside a Harper package warns and skips", () => {
    const host = fixtureHost();
    const other = join(scratch, "other", "bin", "tool.js");
    mkdirSync(join(other, ".."), { recursive: true });
    writeFileSync(other, "// other entry\n");
    writeJson(join(scratch, "other", "package.json"), { name: "other-tool", version: "1.0.0" });
    const warnings: string[] = [];
    const identity = readHarperRuntimeIdentity({
      entryPath: other,
      flairPackageJsonPath: host.flairPackageJsonPath,
      requireCache: {},
      warn: (message) => warnings.push(message),
    });
    expect(identity).toBeNull();
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("does not belong to a Harper package");
  });

  test("an invalid or disabled configured port warns and skips", () => {
    for (const value of ["null", "0", "70000", ""]) {
      const host = fixtureHost();
      const { identity, warnings } = readFixtureIdentity(host, { ROOTPATH: host.root, http_port: value });
      expect(identity, value).toBeNull();
      expect(warnings.length, value).toBe(1);
      expect(warnings[0], value).toContain("no usable configured http_port");
    }
  });

  test("a skip path with a throwing warn returns null without throwing", () => {
    const host = fixtureHost();
    const other = join(scratch, "other-throwing", "bin", "tool.js");
    mkdirSync(join(other, ".."), { recursive: true });
    writeFileSync(other, "// other entry\n");
    writeJson(join(scratch, "other-throwing", "package.json"), { name: "other-tool", version: "1.0.0" });
    const identity = readHarperRuntimeIdentity({
      entryPath: other,
      flairPackageJsonPath: host.flairPackageJsonPath,
      requireCache: {},
      warn: () => {
        throw new Error("warning sink is broken");
      },
    });
    expect(identity).toBeNull();
  });
});

describe("harper warning sink", () => {
  const loggerKey = join("node_modules", "harper", "dist", "utility", "logging", "harper_logger.js");

  for (const [shape, wrap] of [
    ["default export", (warn: (text: string) => void) => ({ default: { warn } })],
    ["module exports", (warn: (text: string) => void) => ({ warn })],
  ] as const) {
    test(`a loaded Harper logger (${shape}) receives the warning and console.warn does not`, () => {
      const logged: string[] = [];
      const consoled: unknown[] = [];
      const original = console.warn;
      console.warn = (message?: unknown) => {
        consoled.push(message);
      };
      try {
        harperWarning("logger message", { [loggerKey]: { exports: wrap((text) => { logged.push(text); }) } });
      } finally {
        console.warn = original;
      }
      expect(logged).toEqual(["logger message"]);
      expect(consoled).toEqual([]);
    });
  }

  test("a throwing Harper logger falls back to console.warn", () => {
    const events: string[] = [];
    const original = console.warn;
    console.warn = () => {
      events.push("console");
    };
    try {
      harperWarning("fallback message", {
        [loggerKey]: {
          exports: { default: { warn: () => { events.push("logger"); throw new Error("logger is broken"); } } },
        },
      });
    } finally {
      console.warn = original;
    }
    expect(events).toEqual(["logger", "console"]);
  });

  test("a throwing console.warn is contained", () => {
    const original = console.warn;
    console.warn = () => {
      throw new Error("console is broken");
    };
    try {
      expect(() => harperWarning("contained", {})).not.toThrow();
    } finally {
      console.warn = original;
    }
  });
});
