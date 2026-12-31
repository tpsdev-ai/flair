/** Return Number(opts.port) when it is greater than zero, otherwise null. */
export function typedPort(opts: { port?: string | number }): number | null {
  if (opts.port === undefined || opts.port === null) return null;
  const n = Number(opts.port);
  return !isNaN(n) && n > 0 ? n : null;
}
