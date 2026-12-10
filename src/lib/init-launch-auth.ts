/**
 * The Harper launch inputs `flair init` builds, and the authentication block
 * it pins on them.
 *
 * Each launch carries the block twice: in HARPER_SET_CONFIG and as one
 * AUTHENTICATION_<KEY> variable per key. The environment builders keep no
 * base-environment value of a variable isAuthenticationInput names.
 */

import { protoSafeRecord } from "./proto-safe-record.js";
import { MANAGED_HARPER_CONFIG } from "./harper-managed-config.js";

export type AuthValue = string | number | boolean | null;
export type Authentication = Record<string, AuthValue>;

/**
 * The authentication block `flair init` pins on the launch inputs it newly
 * generates: the direct-spawn environment and a newly written plist. An
 * already-adopted plist keeps its environment entries, and the launchd service
 * environment is not covered; both are deferred.
 */
export const INIT_AUTHENTICATION: Readonly<Authentication> = Object.freeze({
  authorizeLocal: false,
  enableSessions: true,
});

const AUTHENTICATION_INPUTS: ReadonlySet<string> = new Set(["HARPER_SET_CONFIG", "HARPER_CONFIG", "HARPER_DEFAULT_CONFIG", "DEV_MODE"]);

/**
 * Whether `name` is AUTHENTICATION_*, HARPER_SET_CONFIG, HARPER_CONFIG,
 * HARPER_DEFAULT_CONFIG or DEV_MODE, compared case-insensitively.
 */
export function isAuthenticationInput(name: string): boolean {
  const upper = name.toUpperCase();
  return upper.startsWith("AUTHENTICATION_") || AUTHENTICATION_INPUTS.has(upper);
}

function setVariable(env: Record<string, string>, name: string, value: string): void {
  Object.defineProperty(env, name, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * `baseEnv` without the variables isAuthenticationInput names, then
 * HARPER_SET_CONFIG set to `setConfig` and one AUTHENTICATION_<KEY> per
 * INIT_AUTHENTICATION entry. An exact-case HARPER_SET_CONFIG in `baseEnv`
 * keeps its position and takes `setConfig` as its value.
 */
function closedLaunchEnvironment(baseEnv: Record<string, string | undefined>, setConfig: string): Record<string, string> {
  const copiedKeys = Object.keys(baseEnv).filter(
    (key) => baseEnv[key] !== undefined && (key === "HARPER_SET_CONFIG" || !isAuthenticationInput(key)),
  );
  const env = protoSafeRecord(baseEnv, { keys: copiedKeys }) as Record<string, string>;
  setVariable(env, "HARPER_SET_CONFIG", setConfig);
  for (const [key, value] of Object.entries(INIT_AUTHENTICATION)) {
    setVariable(env, `AUTHENTICATION_${key.toUpperCase()}`, String(value));
  }
  return env;
}

/** The HARPER_SET_CONFIG string: `config` with INIT_AUTHENTICATION as its `authentication` entry. */
export function initHarperSetConfig(config: Record<string, unknown>): string {
  return JSON.stringify({ ...config, authentication: INIT_AUTHENTICATION });
}

/**
 * The HARPER_SET_CONFIG payload `flair init` hands its direct Harper spawn:
 * the instance-specific config with the managed Harper defaults spread over it.
 */
export function buildInitDirectConfig(config: Record<string, unknown>): Record<string, unknown> {
  return { ...config, ...MANAGED_HARPER_CONFIG };
}

/**
 * The HARPER_SET_CONFIG payload `flair init` writes into the launchd plist:
 * the instance-specific config with the managed Harper defaults spread over it.
 */
export function buildInitLaunchdConfig(config: Record<string, unknown>): Record<string, unknown> {
  return { ...config, ...MANAGED_HARPER_CONFIG };
}

/** The direct-spawn environment `flair init` hands Harper, with threads debug off. */
export function buildInitDirectEnv(baseEnv: Record<string, string>): Record<string, string> {
  return { ...baseEnv, THREADS_DEBUG: "false" };
}

/** The direct spawn's HARPER_SET_CONFIG and launch environment. */
export function buildInitDirectLaunch(input: {
  config: Record<string, unknown>;
  env: Record<string, string | undefined>;
}): { setConfig: string; env: Record<string, string> } {
  const setConfig = initHarperSetConfig(input.config);
  return { setConfig, env: closedLaunchEnvironment(input.env, setConfig) };
}

/** The EnvironmentVariables dict buildLaunchdPlist renders. */
export function buildInitLaunchdEnvironment(input: {
  dataDir: string;
  modelsDir: string;
  setConfig: string;
  adminUser: string;
  httpPort: number | string;
  opsNetworkPort: string;
  home: string;
  path: string;
}): Record<string, string> {
  return closedLaunchEnvironment(
    {
      ROOTPATH: input.dataDir,
      FLAIR_MODELS_DIR: input.modelsDir,
      HARPER_SET_CONFIG: input.setConfig,
      DEFAULTS_MODE: "dev",
      HDB_ADMIN_USERNAME: input.adminUser,
      THREADS_COUNT: "1",
      THREADS_DEBUG: "false",
      NODE_HOSTNAME: "localhost",
      HTTP_PORT: String(input.httpPort),
      OPERATIONSAPI_NETWORK_PORT: input.opsNetworkPort,
      LOCAL_STUDIO: "false",
      MQTT_NETWORK_PORT: "null",
      MQTT_NETWORK_SECUREPORT: "null",
      MQTT_WEBSOCKET: "false",
      HOME: input.home,
      PATH: input.path,
    },
    input.setConfig,
  );
}
