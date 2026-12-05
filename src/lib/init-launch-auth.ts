/**
 * The Harper launch inputs `flair init` builds, and the authentication it pins
 * on them.
 *
 * Harper resolves `authenticateLocal`/`authorizeLocal` as environment first,
 * then configuration, then the dev-mode default (harper
 * dist/security/auth.js:86). An inherited AUTHENTICATION_* variable therefore
 * changes the launch even when HARPER_SET_CONFIG carries the same literal
 * block, and a computed or spread property changes the value that is actually
 * launched. Building both the configuration string and the environment here
 * lets the S0 check evaluate the real launch inputs instead of parsing source.
 */

import { protoSafeRecord } from "./proto-safe-record.js";

export type AuthValue = string | number | boolean | null;
export type Authentication = Record<string, AuthValue>;

/** The authentication block `flair init` pins on every Harper launch. */
export const INIT_AUTHENTICATION: Readonly<Authentication> = Object.freeze({
  authorizeLocal: false,
  enableSessions: true,
});

/** The AUTHENTICATION_* variables that carry `authentication` exactly. */
export function authenticationEnvironment(authentication: Readonly<Authentication> = INIT_AUTHENTICATION): Record<string, string> {
  const env: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(authentication)) {
    Object.defineProperty(env, `AUTHENTICATION_${key.toUpperCase()}`, {
      value: String(value),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return env;
}

/**
 * `baseEnv` without any inherited AUTHENTICATION_* variable, plus the pinned
 * block. The pinned values are written last, so nothing in `baseEnv` can
 * change them.
 */
export function closedAuthenticationEnvironment(
  baseEnv: Record<string, string | undefined>,
  authentication: Readonly<Authentication> = INIT_AUTHENTICATION,
): Record<string, string> {
  const copiedKeys = Object.keys(baseEnv).filter((key) => baseEnv[key] !== undefined && !key.startsWith("AUTHENTICATION_"));
  const env = protoSafeRecord(baseEnv, { keys: copiedKeys }) as Record<string, string>;
  for (const [key, value] of Object.entries(authenticationEnvironment(authentication))) {
    Object.defineProperty(env, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return env;
}

/** The HARPER_SET_CONFIG string: `config` with the pinned authentication block last. */
export function initHarperSetConfig(
  config: Record<string, unknown>,
  authentication: Readonly<Authentication> = INIT_AUTHENTICATION,
): string {
  return JSON.stringify({ ...config, authentication });
}

/**
 * The direct-spawn launch inputs: HARPER_SET_CONFIG and the environment the
 * Harper process receives.
 */
export function buildInitDirectLaunch(input: {
  config: Record<string, unknown>;
  env: Record<string, string | undefined>;
  authentication?: Readonly<Authentication>;
}): { setConfig: string; env: Record<string, string> } {
  const authentication = input.authentication ?? INIT_AUTHENTICATION;
  const setConfig = initHarperSetConfig(input.config, authentication);
  const env = closedAuthenticationEnvironment(input.env, authentication);
  Object.defineProperty(env, "HARPER_SET_CONFIG", { value: setConfig, enumerable: true, writable: true, configurable: true });
  return { setConfig, env };
}

/**
 * The environment the launchd plist sets for init's Harper. launchd starts the
 * job with this dict alone, so there is nothing inherited to drop; the pinned
 * AUTHENTICATION_* values are still carried explicitly.
 */
export function buildInitLaunchdEnvironment(input: {
  dataDir: string;
  modelsDir: string;
  setConfig: string;
  adminUser: string;
  httpPort: number | string;
  opsNetworkPort: string;
  home: string;
  path: string;
  authentication?: Readonly<Authentication>;
}): Record<string, string> {
  return closedAuthenticationEnvironment(
    {
      ROOTPATH: input.dataDir,
      FLAIR_MODELS_DIR: input.modelsDir,
      HARPER_SET_CONFIG: input.setConfig,
      DEFAULTS_MODE: "dev",
      HDB_ADMIN_USERNAME: input.adminUser,
      THREADS_COUNT: "1",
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
    input.authentication ?? INIT_AUTHENTICATION,
  );
}

/** The launchd launch inputs: HARPER_SET_CONFIG and the plist environment. */
export function buildInitLaunchdLaunch(input: {
  config: Record<string, unknown>;
  dataDir: string;
  modelsDir: string;
  adminUser: string;
  httpPort: number | string;
  opsNetworkPort: string;
  home: string;
  path: string;
  authentication?: Readonly<Authentication>;
}): { setConfig: string; env: Record<string, string> } {
  const authentication = input.authentication ?? INIT_AUTHENTICATION;
  const setConfig = initHarperSetConfig(input.config, authentication);
  return {
    setConfig,
    env: buildInitLaunchdEnvironment({
      dataDir: input.dataDir,
      modelsDir: input.modelsDir,
      setConfig,
      adminUser: input.adminUser,
      httpPort: input.httpPort,
      opsNetworkPort: input.opsNetworkPort,
      home: input.home,
      path: input.path,
      authentication,
    }),
  };
}
