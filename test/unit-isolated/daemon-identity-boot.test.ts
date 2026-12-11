// daemon-identity-boot.test.ts — flair#3370 slice 2b, isolated.
//
// The boot module runs during Harper's component load: a worker import must
// touch nothing, and a main-thread re-evaluation must publish only once. The
// adapter is pinned to the Harper package node actually started, and every
// publication refusal stays contained with the previous sidecar bytes intact.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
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
  delete (globalThis as unknown as Record<symbol, unknown>)[symbol];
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
    const messages: unknown[] = [];
    const attempted: string[] = [];
    const original = console.warn;
    console.warn = (message?: unknown) => {
      messages.push(message);
    };
    try {
      harperWarning("fallback message", {
        [loggerKey]: {
          exports: { default: { warn: (text: string) => { attempted.push(text); throw new Error("logger is broken"); } } },
        },
      });
    } finally {
      console.warn = original;
    }
    expect(attempted).toEqual(["fallback message"]);
    expect(messages).toEqual(["fallback message"]);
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
