import { readFileSync } from "node:fs";

export type StatReader = (path: string) => string;

/**
 * Whether `pid` is a live process. Signal 0 also succeeds for an exited child
 * whose parent has not reaped it (state `Z`, `<defunct>`), so on Linux read the
 * kernel state; elsewhere fall back to signal 0. A stat read that fails is
 * re-checked with signal 0: ESRCH means the pid was reaped between the calls
 * (not running); success means it is still running; any other error is thrown.
 */
export function childRunning(
  pid: number,
  readStat: StatReader = path => readFileSync(path, "utf8"),
  platform: NodeJS.Platform = process.platform,
  signalZero: (pid: number, signal: 0) => unknown = process.kill,
): boolean {
  try {
    signalZero(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
  if (platform !== "linux") return true;
  let stat: string;
  try {
    stat = readStat(`/proc/${pid}/stat`);
  } catch {
    try {
      signalZero(pid, 0);
      return true;
    } catch (again) {
      if ((again as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw again;
    }
  }
  const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
  return state !== "Z" && state !== "X";
}
