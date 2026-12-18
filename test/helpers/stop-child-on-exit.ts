import { execFileSync } from "node:child_process";

export type KillFn = (pid: number, signal: NodeJS.Signals) => unknown;
export type ProcessTableFn = () => string;

const defaultProcessTable: ProcessTableFn = () =>
  execFileSync("ps", ["-A", "-o", "pid=,pgid=,stat="], { encoding: "utf8" });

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
 * Whether any process in process group `pid` is in a state other than zombie.
 * Throws if the process table cannot be read or parsed.
 */
function groupHasLiveMember(pid: number, readTable: ProcessTableFn): boolean {
  for (const line of readTable().split(/\r?\n/)) {
    if (line.trim() === "") continue;
    const parts = line.trim().split(/\s+/);
    if (parts.length !== 3) {
      throw new Error(`unparsable process table line: ${line}`);
    }
    const [pidText, pgidText, stat] = parts;
    const rowPid = Number(pidText);
    const rowPgid = Number(pgidText);
    if (!Number.isInteger(rowPid) || !Number.isInteger(rowPgid)) {
      throw new Error(`unparsable process table line: ${line}`);
    }
    if (rowPgid !== pid) continue;
    if (!stat.startsWith("Z")) return true;
  }
  return false;
}

/**
 * SIGKILL the child's process group. ESRCH means the group is already gone and
 * is ignored; EPERM means the group is gone only when the process table shows
 * no member in a state other than zombie, otherwise the EPERM is thrown; any
 * other error is thrown.
 */
export function signalProcessGroup(
  pid: number,
  kill: KillFn = process.kill,
  readTable: ProcessTableFn = defaultProcessTable,
): void {
  try {
    kill(processGroupTarget(pid), "SIGKILL");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return;
    if (code === "EPERM") {
      let live: boolean;
      try {
        live = groupHasLiveMember(pid, readTable);
      } catch {
        throw error;
      }
      if (!live) return;
    }
    throw error;
  }
}

/**
 * Stop a detached child when the spawning process exits normally, calls
 * `process.exit`, or receives SIGTERM. Validates the pid before registering any
 * handler, then SIGKILLs the child's process group on exit and on SIGTERM;
 * ESRCH means the group is already gone and is ignored, and an EPERM is
 * ignored only when the process table shows no non-zombie member of the group;
 * any other error is thrown, and the SIGTERM handler re-raises SIGTERM after
 * stopping.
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
