/**
 * Stop a detached keep-alive child when the process that spawned it exits via a
 * normal return, a `process.exit(...)` inside the code under test, or SIGTERM.
 * The child is spawned detached, so it leads its own process group; the group
 * is signalled first and the bare pid is the fallback for a child that is not
 * its group leader. ESRCH means the child is already gone. The stop is
 * idempotent, so an explicit stop after this is harmless.
 */
export function stopChildOnExit(childPid: number): void {
  let stopped = false;
  const signal = (target: number): boolean => {
    try {
      process.kill(target, "SIGKILL");
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
      // A group target can be unusable while the pid still exists; fall back
      // to the pid. A pid failure is real, so let it surface.
      if (target < 0) return false;
      throw error;
    }
  };
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    if (signal(-childPid)) return;
    signal(childPid);
  };
  process.once("exit", stop);
  process.once("SIGTERM", () => {
    stop();
    // Exit by the same signal so a process whose `process.exit` is stubbed
    // (the fixtures replace it) still terminates with the default disposition.
    // `once` has already removed this listener, so the re-raise is unhandled.
    process.kill(process.pid, "SIGTERM");
  });
}
