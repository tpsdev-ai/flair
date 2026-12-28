/**
 * The port a command was given as `--port`, when that value is a positive
 * number; null when the flag was not given or its value is not one.
 *
 * A typed `--port` names the instance on this host, so it outranks
 * FLAIR_TARGET and FLAIR_URL (flair#3672). `--port abc` is not a typed port:
 * it keeps whatever behaviour the caller had for it.
 */
export function typedPort(opts: { port?: string | number }): number | null {
  if (opts.port === undefined || opts.port === null) return null;
  const n = Number(opts.port);
  return !isNaN(n) && n > 0 ? n : null;
}
