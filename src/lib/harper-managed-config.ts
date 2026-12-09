import { MQTT_DISABLED_CONFIG } from "./mqtt-config.js";

/**
 * The Harper configuration flair pins on the instances it installs and starts.
 * Every HARPER_SET_CONFIG builder spreads the threads fragment; the
 * direct-spawn environment carries the same setting as THREADS_DEBUG.
 */
export const MANAGED_THREADS_CONFIG = Object.freeze({
  threads: Object.freeze({ debug: false }),
});

/** The configuration flair's HARPER_SET_CONFIG payloads share. */
export const MANAGED_HARPER_CONFIG = Object.freeze({
  mqtt: MQTT_DISABLED_CONFIG,
  localStudio: Object.freeze({ enabled: false }),
  ...MANAGED_THREADS_CONFIG,
});

export interface KeptHarperDevDefault {
  /** Flattened Harper config name, as applyInstallModeDefaults emits it. */
  key: string;
  /** Why flair leaves this development default alone. */
  reason: string;
}

/**
 * Harper development-install defaults that flair keeps on purpose. Every other
 * key `applyInstallModeDefaults({}, "dev")` returns must be set by flair's
 * payload; a new development default with no entry here fails
 * test/unit/harper-dev-defaults-3331.test.ts.
 */
export const KEPT_HARPER_DEV_DEFAULTS: readonly KeptHarperDevDefault[] = Object.freeze([
  {
    key: "http_securePort",
    reason: "flair leaves the plaintext bind's TLS partner unset unless the instance configuration sets it.",
  },
  {
    key: "operationsApi_network_securePort",
    reason: "flair leaves the operations API's TLS partner unset unless the instance configuration sets it.",
  },
  { key: "threads_count", reason: "flair leaves the worker count to the instance configuration." },
  { key: "node_hostname", reason: "flair leaves the node hostname to the instance configuration." },
  {
    key: "logging_stdStreams",
    reason: "flair leaves Harper's standard-stream logging at the development default.",
  },
  { key: "logging_level", reason: "flair leaves Harper's log level at the development default." },
  {
    key: "applications_allowedDirectory",
    reason: "flair installs no applications and leaves the applications directory at the development default.",
  },
]);
