/**
 * Read the running Harper process's identity from the host Harper itself.
 *
 * The adapter resolves from the running entry (`realpath(process.argv[1])`);
 * the nearest existing package.json must name Harper. It never resolves a
 * Harper package from Flair's adjacent `node_modules` and never initializes
 * one: the environment manager's exports are taken from the CommonJS cache, so
 * a Flair-side copy of Harper cannot stand in for the process that is running.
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

type JsonRead =
  | { kind: "missing" }
  | { kind: "invalid"; path: string }
  | { kind: "ok"; value: JsonRecord };

function readJsonFile(path: string): JsonRead {
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (err) {
    return (err as { code?: unknown })?.code === "ENOENT" ? { kind: "missing" } : { kind: "invalid", path };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? { kind: "ok", value: parsed as JsonRecord }
      : { kind: "invalid", path };
  } catch {
    return { kind: "invalid", path };
  }
}

function defaultFlairPackageJsonPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json");
}

type PackageLookup =
  | { kind: "ok"; path: string; value: JsonRecord }
  | { kind: "missing" }
  | { kind: "unreadable"; path: string }
  | { kind: "not-harper"; path: string };

/** Resolve the nearest existing package.json above entryPath; it must name Harper. */
function harperPackageJsonPath(entryPath: string): PackageLookup {
  let dir = dirname(entryPath);
  for (let depth = 0; depth < 16; depth += 1) {
    const candidate = join(dir, "package.json");
    const read = readJsonFile(candidate);
    if (read.kind === "invalid") return { kind: "unreadable", path: candidate };
    if (read.kind === "ok") {
      return read.value.name === "harper"
        ? { kind: "ok", path: candidate, value: read.value }
        : { kind: "not-harper", path: candidate };
    }
    const parent = dirname(dir);
    if (parent === dir) return { kind: "missing" };
    dir = parent;
  }
  return { kind: "missing" };
}

function harperEntryMatchesPackage(
  entryPath: string,
  packageDir: string,
  pkg: JsonRecord,
  realpath: (path: string) => string,
): "ok" | "missing-bin" | "mismatch" {
  const bin = pkg.bin;
  let relative: string | null = null;
  if (typeof bin === "string" && bin.length > 0) {
    relative = bin;
  } else if (bin !== null && typeof bin === "object" && typeof (bin as JsonRecord).harper === "string") {
    const declared = (bin as JsonRecord).harper as string;
    if (declared.length > 0) relative = declared;
  }
  if (relative === null) return "missing-bin";
  try {
    return realpath(join(packageDir, relative)) === entryPath ? "ok" : "mismatch";
  } catch {
    return "mismatch";
  }
}

function defaultWarn(message: string): void {
  harperWarning(message);
}

/**
 * Log through a loaded Harper logger (the first harper_logger.js in the module
 * cache), contained. A logger that is absent or throws must not turn an
 * identity skip into a failure of the host process.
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
    return skip(`daemon identity: the Harper entry ${argvEntry} could not be resolved (${formatThrown(err)})`);
  }

  const harperLookup = harperPackageJsonPath(entryPath);
  if (harperLookup.kind === "missing" || harperLookup.kind === "not-harper") {
    return skip(`daemon identity: ${entryPath} does not belong to a Harper package`);
  }
  if (harperLookup.kind === "unreadable") {
    return skip(`daemon identity: the package manifest at ${harperLookup.path} is unreadable`);
  }
  const harperPackageJson = harperLookup.path;
  const harperPackage = harperLookup.value;
  if (typeof harperPackage.version !== "string" || harperPackage.version.length === 0) {
    return skip(`daemon identity: Harper metadata at ${harperPackageJson} has no version`);
  }
  const harperDir = dirname(harperPackageJson);
  const entryMatch = harperEntryMatchesPackage(entryPath, harperDir, harperPackage, realpath);
  if (entryMatch === "missing-bin") {
    return skip(`daemon identity: the Harper package at ${harperDir} has no valid bin declaration`);
  }
  if (entryMatch === "mismatch") {
    return skip(`daemon identity: ${entryPath} is not the entry of the Harper package at ${harperDir}`);
  }

  const flairPackageJson = options.flairPackageJsonPath ?? defaultFlairPackageJsonPath();
  const flairRead = readJsonFile(flairPackageJson);
  if (flairRead.kind !== "ok") {
    return skip(`daemon identity: Flair metadata at ${flairPackageJson} is unreadable`);
  }
  const flairVersion = flairRead.value.version;
  if (typeof flairVersion !== "string" || flairVersion.length === 0) {
    return skip(`daemon identity: Flair metadata at ${flairPackageJson} is unreadable`);
  }
  const flairPackage = flairRead.value;
  const dependencies = flairPackage.dependencies;
  const pinnedHarper = dependencies !== null && typeof dependencies === "object"
    ? (dependencies as JsonRecord).harper
    : undefined;
  if (typeof pinnedHarper !== "string" || pinnedHarper.length === 0 || pinnedHarper !== harperPackage.version) {
    return skip(
      `daemon identity: loaded Harper ${harperPackage.version} does not match the version ${String(pinnedHarper)} this Flair package pins`,
    );
  }

  const environmentManagerPath = join(harperDir, "dist", "utility", "environment", "environmentManager.js");
  let cache: Record<string, { exports?: unknown } | undefined>;
  try {
    cache = options.requireCache ?? createRequire(entryPath).cache;
  } catch (err) {
    return skip(`daemon identity: the Harper module cache could not be read (${formatThrown(err)})`);
  }
  let resolvedEnvironmentManager: string;
  try {
    resolvedEnvironmentManager = realpath(environmentManagerPath);
  } catch (err) {
    return skip(`daemon identity: the loaded Harper environment manager is unavailable (${formatThrown(err)})`);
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
    return skip(`daemon identity: Harper could not report ROOTPATH (${formatThrown(err)})`);
  }
  if (typeof root !== "string" || root.length === 0) {
    return skip("daemon identity: Harper has no resolved ROOTPATH");
  }

  let configuredPort: unknown;
  try {
    configuredPort = environment.get("http_port");
  } catch (err) {
    return skip(`daemon identity: Harper could not report http_port (${formatThrown(err)})`);
  }
  if (typeof configuredPort === "string" && configuredPort.includes("/")) {
    return skip("daemon identity: Harper's configured http_port names a Unix domain socket");
  }
  const port = harperPortValue(configuredPort);
  if (port === null) {
    return skip("daemon identity: Harper has no usable configured http_port");
  }

  return {
    root,
    port,
    flairVersion,
    harperVersion: harperPackage.version,
  };
}

/** Format any thrown value without throwing: guarded message read, then String(). */
export function formatThrown(err: unknown): string {
  let message: unknown;
  try {
    message = (err as { message?: unknown } | null)?.message;
  } catch {
    message = undefined;
  }
  if (typeof message === "string" && message.length > 0) return message;
  try {
    const text = String(err);
    return text.length > 0 ? text : "unknown error";
  } catch {
    return "unknown error";
  }
}
