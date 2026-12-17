import { MQTT_DISABLED_CONFIG } from "./mqtt-config.js";

/**
 * The Harper configuration shared by flair's three HARPER_SET_CONFIG payload
 * builders, which each spread MANAGED_HARPER_CONFIG; the direct-spawn
 * environment carries the threads setting as THREADS_DEBUG.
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
  {
    key: "threads_count",
    reason: "init and the launchd environments pin THREADS_COUNT=1; the direct-spawn restarts do not pin it, so the saved instance configuration applies unless the inherited environment sets THREADS_COUNT.",
  },
  {
    key: "node_hostname",
    reason: "init and the launchd environments pin NODE_HOSTNAME=localhost; the direct-spawn restarts do not pin it, so the saved instance configuration applies unless the inherited environment sets NODE_HOSTNAME.",
  },
  {
    key: "logging_stdStreams",
    reason: "flair leaves Harper's standard-stream logging at the development default.",
  },
  { key: "logging_level", reason: "flair leaves Harper's log level at the development default." },
  {
    key: "applications_allowedDirectory",
    reason:
      "Flair runs `harper run .` from its installed package directory, whose `config.yaml` (`jsResource: dist/resources/*.js`) fixes the resources it loads. Flair leaves `applications.allowedDirectory` at Harper's development default of `any` (Flair's launches set `DEFAULTS_MODE=dev`; Harper's shipped default is `app`) unless the operator configures it. Deployments and configuration writes go through the admin-authenticated operations API, over its TCP port or the domain socket. The socket is owner-only (0700 parent directory, 0600 socket) unless `FLAIR_SOCKET_GROUP` widens it to the named group (test/unit/ops-socket-posture.test.ts). Direct edits need write access, as the owning OS user, to the instance data directory (0700) or the package directory.",
  },
]);
