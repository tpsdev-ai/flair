/**
 * Read the running Harper process's identity from the host Harper itself.
 *
 * The adapter is anchored to the Harper entry node was started with
 * (`realpath(process.argv[1])`). It never resolves a Harper package from
 * Flair's adjacent `node_modules` and never initializes one: the environment
 * manager's exports are taken from the CommonJS cache, so a Flair-side copy of
 * Harper cannot stand in for the process that is running.
 *
 * Root and port are read through the loaded environment manager, exactly as
 * Harper's own run path reads them. A value Harper did not resolve (or one
 * Flair's port parser (harperPortValue) rejects) is a skip, never a guessed
 * fallback.
 */
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { harperPortValue } from "./harper-port-value.js";

export interface HarperRuntimeIdentity {
  /** Harper's resolved ROOTPATH — the directory holding hdb.pid. */
  root: string;
  /** Harper's resolved, enabled http_port. */
  port: number;
  /** Version of the Flair package this module loaded from. */
  flairVersion: string;
  /** Version of the Harper package named by the running entry. */
  harperVersion: string;
}

export interface HarperRuntimeIdentityOptions {
  /** Defaults to `process.argv[1]`, the script node was started with. */
  entryPath?: string | undefined;
  /** Defaults to the package.json two levels above this module. */
  flairPackageJsonPath?: string;
  /** Defaults to the process CommonJS cache. */
  requireCache?: Record<string, { exports?: unknown } | undefined>;
  /** Defaults to the loaded Harper logger, contained; falls back to console. */
  warn?: (message: string) => void;
  realpath?: (path: string) => string;
}

type JsonRecord = Record<string, unknown>;

function readJsonFile(path: string): JsonRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    return parsed !== null && typeof parsed === "object" ? (parsed as JsonRecord) : null;
  } catch {
    return null;
  }
}

function defaultFlairPackageJsonPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json");
}

/** Resolve the nearest package.json above `entryPath` and require it to be Harper's. */
function harperPackageJsonPath(entryPath: string, realpath: (path: string) => string): string | null {
  let dir = dirname(entryPath);
  for (let depth = 0; depth < 16; depth += 1) {
    const candidate = join(dir, "package.json");
    const pkg = readJsonFile(candidate);
    if (pkg !== null) {
      return pkg.name === "harper" ? candidate : null;
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

function harperEntryMatchesPackage(
  entryPath: string,
  packageDir: string,
  pkg: JsonRecord,
  realpath: (path: string) => string,
): boolean {
  const bin = pkg.bin;
  const relative = typeof bin === "string"
    ? bin
    : bin !== null && typeof bin === "object" && typeof (bin as JsonRecord).harper === "string"
      ? (bin as JsonRecord).harper as string
      : "dist/bin/harper.js";
  try {
    return realpath(join(packageDir, relative)) === entryPath;
  } catch {
    return false;
  }
}

function defaultWarn(message: string): void {
  harperWarning(message);
}

/**
 * Log through the running Harper's logger, contained. A logger that is absent
 * or throws must not turn an identity skip into a failure of the host process.
 */
export function harperWarning(
  message: string,
  requireCache?: Record<string, { exports?: unknown } | undefined>,
): void {
  try {
    const cache = requireCache ?? createRequire(import.meta.url).cache;
    for (const key of Object.keys(cache)) {
      if (!key.endsWith(`${join("dist", "utility", "logging", "harper_logger.js")}`)) continue;
      const exports = cache[key]?.exports as JsonRecord | undefined;
      const logger = (exports?.default ?? exports) as { warn?: unknown } | undefined;
      if (logger && typeof logger.warn === "function") {
        (logger.warn as (text: string) => void)(message);
        return;
      }
    }
  } catch {
    // Fall through to the contained console path.
  }
  try {
    console.warn(message);
  } catch {
    // Nothing left to contain to.
  }
}

/**
 * Read the running host's root, configured port and versions, or return null
 * after warning. The caller publishes only when this returns an identity.
 */
export function readHarperRuntimeIdentity(
  options: HarperRuntimeIdentityOptions = {},
): HarperRuntimeIdentity | null {
  const warn = options.warn ?? defaultWarn;
  const realpath = options.realpath ?? realpathSync;
  const skip = (message: string): null => {
    try {
      warn(message);
    } catch {
      // A warning failure is contained, like every other failure in this path.
    }
    return null;
  };

  const argvEntry = options.entryPath ?? process.argv[1];
  if (typeof argvEntry !== "string" || argvEntry.length === 0) {
    return skip("daemon identity: no Harper entry is available in process.argv");
  }

  let entryPath: string;
  try {
    entryPath = realpath(argvEntry);
  } catch (err) {
    return skip(`daemon identity: the Harper entry ${argvEntry} could not be resolved (${messageOf(err)})`);
  }

  const harperPackageJson = harperPackageJsonPath(entryPath, realpath);
  if (harperPackageJson === null) {
    return skip(`daemon identity: ${entryPath} does not belong to a Harper package`);
  }
  const harperPackage = readJsonFile(harperPackageJson);
  if (harperPackage === null || typeof harperPackage.version !== "string") {
    return skip(`daemon identity: Harper metadata at ${harperPackageJson} is unreadable`);
  }
  const harperDir = dirname(harperPackageJson);
  if (!harperEntryMatchesPackage(entryPath, harperDir, harperPackage, realpath)) {
    return skip(`daemon identity: ${entryPath} is not the entry of the Harper package at ${harperDir}`);
  }

  const flairPackageJson = options.flairPackageJsonPath ?? defaultFlairPackageJsonPath();
  const flairPackage = readJsonFile(flairPackageJson);
  if (flairPackage === null || typeof flairPackage.version !== "string") {
    return skip(`daemon identity: Flair metadata at ${flairPackageJson} is unreadable`);
  }
  const dependencies = flairPackage.dependencies;
  const pinnedHarper = dependencies !== null && typeof dependencies === "object"
    ? (dependencies as JsonRecord).harper
    : undefined;
  if (typeof pinnedHarper !== "string" || pinnedHarper !== harperPackage.version) {
    return skip(
      `daemon identity: loaded Harper ${harperPackage.version} does not match the version ${String(pinnedHarper)} this Flair package pins`,
    );
  }

  const environmentManagerPath = join(harperDir, "dist", "utility", "environment", "environmentManager.js");
  let cache: Record<string, { exports?: unknown } | undefined>;
  try {
    cache = options.requireCache ?? createRequire(entryPath).cache;
  } catch (err) {
    return skip(`daemon identity: the Harper module cache could not be read (${messageOf(err)})`);
  }
  let resolvedEnvironmentManager: string;
  try {
    resolvedEnvironmentManager = realpath(environmentManagerPath);
  } catch (err) {
    return skip(`daemon identity: the loaded Harper environment manager is unavailable (${messageOf(err)})`);
  }
  const environment = cache[resolvedEnvironmentManager]?.exports as
    | { get?: (name: string) => unknown }
    | undefined;
  if (!environment || typeof environment.get !== "function") {
    return skip("daemon identity: the running Harper has not loaded its environment manager");
  }

  let root: unknown;
  try {
    root = environment.get("ROOTPATH");
  } catch (err) {
    return skip(`daemon identity: Harper could not report ROOTPATH (${messageOf(err)})`);
  }
  if (typeof root !== "string" || root.length === 0) {
    return skip("daemon identity: Harper has no resolved ROOTPATH");
  }

  let configuredPort: unknown;
  try {
    configuredPort = environment.get("http_port");
  } catch (err) {
    return skip(`daemon identity: Harper could not report http_port (${messageOf(err)})`);
  }
  const port = harperPortValue(configuredPort);
  if (port === null) {
    return skip("daemon identity: Harper has no usable configured http_port");
  }

  return {
    root,
    port,
    flairVersion: flairPackage.version,
    harperVersion: harperPackage.version,
  };
}

function messageOf(err: unknown): string {
  const message = (err as { message?: unknown })?.message;
  return typeof message === "string" && message.length > 0 ? message : String(err);
}
