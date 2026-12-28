/**
 * The port a command was given as `--port`, when that value is a positive
 * number; null when the flag was not given or its value is not one.
 */
export function typedPort(opts: { port?: string | number }): number | null {
  if (opts.port === undefined || opts.port === null) return null;
  const n = Number(opts.port);
  return !isNaN(n) && n > 0 ? n : null;
}
