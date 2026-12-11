// What an `hdb.pid` may hold, as the sidecar publisher, the CLI's daemon-state
// evidence (`readPidfile`) and doctor's PID checks parse it.

/** The most bytes the bounded `hdb.pid` reads (the sidecar publisher and `readPidfile`) accept: a pid and a newline fit well inside it. */
export const PIDFILE_MAX_BYTES = 32;

/**
 * The process id an hdb.pid value names, or null when it names none: only a
 * decimal integer from 1 to 2147483647 counts. `process.kill(0, 0)` probes
 * the caller's own process group, so an empty file (`Number("")` is 0) or "0"
 * must never reach a liveness check; `process.kill` throws above 2147483647,
 * which the stale-PID step would otherwise report as a dead process
 * (flair#3373). Text such as `0x1092` or `4.242e3` names no process.
 */
export function parsePidFileValue(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const pid = Number(raw);
  return pid > 0 && pid <= 2147483647 ? pid : null;
}
