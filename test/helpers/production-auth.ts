/**
 * The authentication configuration `flair init` pins on every Harper it
 * launches, and the checks that keep what it launches equal to that block.
 *
 * `flair init` builds each Harper launch through the builders in
 * src/lib/init-launch-auth.ts: a HARPER_SET_CONFIG string and the environment
 * the process receives. These checks call those builders and resolve the
 * EFFECTIVE authentication with Harper's precedence (environment over
 * configuration over the default), so a computed, spread or environment value
 * cannot hide behind an unchanged literal block. `assertProductionAuth` layers
 * the same block on the shared test Harper and compares the running instance's
 * own configuration.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  INIT_AUTHENTICATION,
  buildInitDirectLaunch,
  buildInitLaunchdLaunch,
  type AuthValue,
  type Authentication,
} from "../../src/lib/init-launch-auth.js";
import type { HarperInstance } from "./harper-lifecycle";

export type { AuthValue, Authentication };

/** The `authentication` block `flair init` writes. */
export const PRODUCTION_AUTHENTICATION: Readonly<Authentication> = Object.freeze({ authorizeLocal: false, enableSessions: true });

/** The repository these helpers belong to. */
const HELPER_REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

export class ProductionAuthError extends Error {
  constructor(detail: string) {
    super(`production authentication check failed: ${detail}`);
    this.name = "ProductionAuthError";
  }
}

/**
 * Ambient variables that could change Harper's authentication outside the
 * layered block: Harper reads AUTHENTICATION_AUTHORIZELOCAL ahead of the
 * configuration, and DEV_MODE when no authorizeLocal is configured
 * (dist/security/auth.js:86-88).
 */
const AMBIENT_AUTH_OVERRIDES = ["AUTHENTICATION_AUTHORIZELOCAL", "AUTHENTICATION_ENABLESESSIONS", "DEV_MODE"] as const;

/** A startHarper serverEnv with the production authentication block layered on top. */
export function withProductionAuth(serverEnv: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  if (Object.prototype.hasOwnProperty.call(serverEnv, "HARPER_SET_CONFIG")) {
    throw new ProductionAuthError("the serverEnv already sets HARPER_SET_CONFIG; the production authentication block cannot be layered on it");
  }
  const layered: Record<string, string | undefined> = { ...serverEnv, HARPER_SET_CONFIG: JSON.stringify({ authentication: PRODUCTION_AUTHENTICATION }) };
  for (const name of AMBIENT_AUTH_OVERRIDES) layered[name] = undefined;
  return layered;
}

/** One `flair init` Harper launch: the configuration string and the environment it receives. */
export interface LaunchInputs {
  /** Human-readable launch path, named in failures. */
  path: string;
  /** The HARPER_SET_CONFIG value handed to Harper. */
  setConfig: string;
  /** The environment handed to Harper. */
  env: Record<string, string | undefined>;
}

/** The effective authentication of one launch, with the launch path that resolved it. */
export interface LaunchedAuthentication {
  path: string;
  authentication: Authentication;
}

function parseBoolean(raw: string, at: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  throw new ProductionAuthError(`${at} is ${JSON.stringify(raw)}, not a boolean`);
}

function parseEnvValue(raw: string, expected: AuthValue, at: string): AuthValue {
  if (typeof expected === "boolean") return parseBoolean(raw, at);
  if (typeof expected === "number") {
    const parsed = Number(raw);
    if (raw.trim() === "" || Number.isNaN(parsed)) throw new ProductionAuthError(`${at} is ${JSON.stringify(raw)}, not a number`);
    return parsed;
  }
  if (expected === null) {
    if (raw.trim().toLowerCase() === "null") return null;
    throw new ProductionAuthError(`${at} is ${JSON.stringify(raw)}, not null`);
  }
  return raw;
}

/** Harper's default for a key when neither environment nor configuration carries it. */
function harperDefault(key: string, env: Record<string, string | undefined>, path: string): AuthValue | undefined {
  if (key === "authorizeLocal") {
    return env.DEV_MODE === undefined ? false : parseBoolean(env.DEV_MODE, `${path}: DEV_MODE`);
  }
  if (key === "enableSessions") return true;
  return undefined;
}

function resolveKey(
  key: string,
  expected: AuthValue | undefined,
  authBlock: Record<string, unknown>,
  env: Record<string, string | undefined>,
  path: string,
): AuthValue {
  const envName = `AUTHENTICATION_${key.toUpperCase()}`;
  const envValue = env[envName];
  const hasConfig = Object.prototype.hasOwnProperty.call(authBlock, key);
  const configValue = authBlock[key];

  if (envValue !== undefined) {
    if (expected === undefined) return envValue;
    return parseEnvValue(envValue, expected, `${path}: ${envName}`);
  }
  if (hasConfig) {
    if (configValue === null || !["string", "number", "boolean"].includes(typeof configValue)) {
      throw new ProductionAuthError(`${path}: authentication.${key} is not a scalar value`);
    }
    if (expected !== undefined && configValue !== null && typeof configValue !== typeof expected) {
      throw new ProductionAuthError(`${path}: authentication.${key} is ${typeof configValue}, not ${typeof expected}`);
    }
    return configValue as AuthValue;
  }
  const fallback = harperDefault(key, env, path);
  if (fallback !== undefined) return fallback;
  throw new ProductionAuthError(`${path}: authentication.${key} cannot be resolved: no environment value, no configuration value and no default`);
}

/** The EFFECTIVE authentication `launch` starts Harper with, resolved with Harper's precedence. */
export function launchAuthentication(launch: LaunchInputs): Authentication {
  let parsed: unknown;
  try {
    parsed = JSON.parse(launch.setConfig);
  } catch {
    throw new ProductionAuthError(`${launch.path}: HARPER_SET_CONFIG is not JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ProductionAuthError(`${launch.path}: HARPER_SET_CONFIG is not an object`);
  }
  const authBlock = (parsed as Record<string, unknown>).authentication;
  if (!authBlock || typeof authBlock !== "object" || Array.isArray(authBlock)) {
    throw new ProductionAuthError(`${launch.path}: HARPER_SET_CONFIG carries no authentication block`);
  }
  const block = authBlock as Record<string, unknown>;
  const keys = [...new Set([...Object.keys(PRODUCTION_AUTHENTICATION), ...Object.keys(block)])];
  const authentication: Authentication = {};
  for (const key of keys) {
    const expected = Object.prototype.hasOwnProperty.call(PRODUCTION_AUTHENTICATION, key) ? PRODUCTION_AUTHENTICATION[key] : undefined;
    authentication[key] = resolveKey(key, expected, block, launch.env, launch.path);
  }
  return authentication;
}

/** Every launch's effective authentication, named by launch path. */
export function effectiveLaunchAuthentication(launches: LaunchInputs[]): LaunchedAuthentication[] {
  return launches.map((launch) => ({ path: launch.path, authentication: launchAuthentication(launch) }));
}

/**
 * Fails, naming the launch path and each key, unless every launch resolves to
 * exactly `PRODUCTION_AUTHENTICATION`. An unresolvable value also fails.
 */
export function assertEffectiveLaunchAuthentication(launches: LaunchInputs[]): LaunchedAuthentication[] {
  const resolved = effectiveLaunchAuthentication(launches);
  for (const { path, authentication } of resolved) {
    const diffs = authenticationDiffs(PRODUCTION_AUTHENTICATION, authentication, `${path} starts Harper with`, true);
    if (diffs.length > 0) throw new ProductionAuthError(`${path}: ${diffs.join("; ")}`);
  }
  return resolved;
}

/** The launch inputs the real init builders produce, for both launch paths. */
export function initLaunchInputs(): LaunchInputs[] {
  const config = {
    rootPath: "/tmp/flair-s0",
    http: { port: 9926, cors: true, corsAccessList: [] },
    operationsApi: { network: { port: "127.0.0.1:9925" } },
    mqtt: { network: { port: null, securePort: null }, webSocket: false },
    localStudio: { enabled: false },
  };
  const direct = buildInitDirectLaunch({ config, env: process.env });
  const launchd = buildInitLaunchdLaunch({
    config,
    dataDir: "/tmp/flair-s0",
    modelsDir: "/tmp/flair-s0/models",
    adminUser: "admin",
    httpPort: 9926,
    opsNetworkPort: "127.0.0.1:9925",
    home: "/tmp/flair-s0-home",
    path: "/usr/bin:/bin",
  });
  return [
    { path: "the direct spawn", ...direct },
    { path: "the launchd service", ...launchd },
  ];
}

/** `flair init`'s authentication, resolved from the launch inputs it builds. */
export function repoInitAuthentication(_repoRoot: string = HELPER_REPO): Authentication {
  const [first] = assertEffectiveLaunchAuthentication(initLaunchInputs());
  return first.authentication;
}

/**
 * Every key whose value differs between flair init's block and the compared
 * one, named. With `exact`, a key only the compared block carries also counts.
 */
export function authenticationDiffs(init: Authentication, compared: Record<string, unknown>, label: string, exact: boolean): string[] {
  const keys = new Set([...Object.keys(init), ...(exact ? Object.keys(compared) : [])]);
  const diffs: string[] = [];
  for (const k of [...keys].sort()) {
    const want = Object.prototype.hasOwnProperty.call(init, k) ? JSON.stringify(init[k]) : "(unset)";
    const got = Object.prototype.hasOwnProperty.call(compared, k) ? JSON.stringify(compared[k]) : "(unset)";
    if (want !== got) diffs.push(`authentication.${k}: flair init writes ${want}, ${label} ${got}`);
  }
  return diffs;
}

/** The started instance's own authentication configuration, read through its operations API. */
export async function runningAuthentication(h: Pick<HarperInstance, "opsURL" | "admin">): Promise<Record<string, unknown>> {
  const res = await fetch(h.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Basic ${Buffer.from(`${h.admin.username}:${h.admin.password}`).toString("base64")}` },
    body: JSON.stringify({ operation: "get_configuration" }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (res.status !== 200) throw new ProductionAuthError(`get_configuration answered ${res.status}`);
  let config: any;
  try {
    config = JSON.parse(text);
  } catch {
    throw new ProductionAuthError("get_configuration answered a body that is not JSON");
  }
  if (!config || typeof config.authentication !== "object" || config.authentication === null) {
    throw new ProductionAuthError("get_configuration carries no authentication section");
  }
  return config.authentication as Record<string, unknown>;
}

/** Fails, naming each key, unless the started instance runs flair init's authentication values. */
export async function assertProductionAuth(h: Pick<HarperInstance, "opsURL" | "admin">, repoRoot: string = HELPER_REPO): Promise<void> {
  const init = repoInitAuthentication(repoRoot);
  const diffs = [
    ...authenticationDiffs(init, PRODUCTION_AUTHENTICATION, "the layered block sets", true),
    ...authenticationDiffs(init, await runningAuthentication(h), "the running instance has", false),
  ];
  if (diffs.length > 0) throw new ProductionAuthError(diffs.join("; "));
}

/** The block the builders pin, for tests that compare it with the harness block. */
export const INIT_AUTHENTICATION_BLOCK = INIT_AUTHENTICATION;
