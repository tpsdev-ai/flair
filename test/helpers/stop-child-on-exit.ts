export type KillFn = (pid: number, signal: NodeJS.Signals) => unknown;

/**
 * The process-group target for `pid`: its negated pid. Throws unless `pid` is
 * an integer greater than 1, because a target of 0 is the caller's own process
 * group and -1 is every process the user can signal.
 */
export function processGroupTarget(pid: number): number {
  if (!Number.isInteger(pid) || pid <= 1) {
    throw new RangeError(`refusing to signal process group for pid ${String(pid)}`);
  }
  return -pid;
}

/**
 * SIGKILL the child's process group. ESRCH means the group is already gone and
 * is ignored; any other error is thrown.
 */
export function signalProcessGroup(pid: number, kill: KillFn = process.kill): void {
  try {
    kill(processGroupTarget(pid), "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    throw error;
  }
}

/**
 * Stop a detached child when the spawning process exits normally, calls
 * `process.exit`, or receives SIGTERM. Validates the pid before registering any
 * handler, then SIGKILLs the child's process group on exit and on SIGTERM;
 * ESRCH means the group is already gone and is ignored, any other error is
 * thrown, and the SIGTERM handler re-raises SIGTERM after stopping.
 */
export function stopChildOnExit(childPid: number, kill: KillFn = process.kill): void {
  processGroupTarget(childPid);
  process.once("exit", () => signalProcessGroup(childPid, kill));
  process.once("SIGTERM", () => {
    signalProcessGroup(childPid, kill);
    // Exit by the same signal so a process whose `process.exit` is stubbed
    // still terminates with the default disposition. `once` has already
    // removed this listener, so the re-raise is unhandled.
    process.kill(process.pid, "SIGTERM");
  });
}
