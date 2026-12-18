/**
 * listener-table.ts — the processes the OS lists as LISTENING on a TCP port
 * (flair#2526). The answer comes from the kernel's socket table, never from
 * anything a listener says about itself and never from a PID file.
 *
 * Per platform:
 *   - Linux: the LISTEN rows (state `0A`) of `/proc/net/tcp` and
 *     `/proc/net/tcp6` whose local port is `port` name socket inodes; the
 *     processes holding those inodes are the ones whose `/proc/<pid>/fd/*` link
 *     reads `socket:[<inode>]`. No external tool.
 *   - every other platform (macOS included): `lsof -nP -iTCP:<port>
 *     -sTCP:LISTEN -Fp`, whose `p<pid>` lines name the processes.
 *
 * Its limit: both read only what this CLI can see. Linux `/proc/net` lists
 * this process's network namespace, and `/proc/<pid>/fd` of a process this
 * user may not inspect is unreadable; macOS lsof lists only processes this
 * user may inspect. A listener outside that view (in another network
 * namespace or container, or owned by a user this CLI may not inspect) is
 * absent from the table or has no owner the table can name, and a port
 * reached through a forward is held by the forwarder (docker-proxy, ssh -L).
 * Callers refuse a listener they cannot see, and a forwarder whose observed
 * command line does not match Harper's. A CLI inside the same container, or
 * allowed to inspect that user's processes, sees the listener.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { isIPv4, isIPv6 } from "node:net";
import { endianness } from "node:os";
import { isAbsolute } from "node:path";
import { parseProcStatStartTime } from "./daemon-liveness.js";
import { escapeTerminalText } from "./terminal-text.js";

/** What the listener table says about one TCP port. `pids` are distinct and sorted. */
export type ListenerRead =
  | { kind: "listeners"; pids: number[] }
  | { kind: "unavailable"; reason: string; remedy: string };

/** The lsof command line the non-Linux reader runs for `port`. */
export function lsofListenerArgs(port: number): string[] {
  return ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"];
}

/** What to do when the table does not show this CLI the listener, or shows a forwarder. */
export const LISTENER_VISIBILITY_REMEDY =
  "Run this command where it can see Harper's own listener: on the host (or inside the container) where Harper "
  + "runs, as a user allowed to inspect Harper's process. A port held by a forwarder whose command line does not "
  + "match Harper's (such as docker-proxy or ssh -L) is refused.";

/**
 * Parse `lsof -Fp` output into the distinct listening pids, sorted. Only `p`
 * lines carry a pid; lsof's other field lines (`f<fd>` and the like) are
 * ignored. A `p` line that is not a positive integer makes the whole output
 * unusable (null): the caller refuses rather than guessing.
 */
export function parseLsofListenerPids(output: string): number[] | null {
  const pids = new Set<number>();
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("p")) continue;
    const pid = Number(line.slice(1));
    if (!/^p[0-9]+$/.test(line) || !Number.isSafeInteger(pid) || pid <= 0) return null;
    pids.add(pid);
  }
  return [...pids].sort((a, b) => a - b);
}

/**
 * Parse one `/proc/net/tcp` or `/proc/net/tcp6` table into the socket inodes
 * LISTENING (state `0A`) on `port`. The local address is `<hex addr>:<hex
 * port>`; inode 0 (no owning socket) is skipped. A data row with fewer than 10
 * columns makes the table unusable (null).
 */
export function parseProcNetTcpListenInodes(table: string, port: number): string[] | null {
  const inodes: string[] = [];
  const rows = table.split("\n").slice(1);
  for (const row of rows) {
    const cols = row.trim().split(/\s+/);
    if (cols.length === 1 && cols[0] === "") continue;
    if (cols.length < 10) return null;
    const local = cols[1];
    const colon = local.lastIndexOf(":");
    if (colon < 0) return null;
    const localPort = Number.parseInt(local.slice(colon + 1), 16);
    if (cols[3] !== "0A" || localPort !== port) continue;
    if (!/^[0-9]+$/.test(cols[9])) return null;
    if (cols[9] !== "0") inodes.push(cols[9]);
  }
  return inodes;
}

/** The I/O the readers use; tests replace parts of it. */
export interface ListenerTableIo {
  platform: NodeJS.Platform;
  /** Run lsof with these arguments and return its stdout; throws as `execFileSync` does, with lsof's stdout and stderr on the error. */
  runLsof: (args: string[]) => string;
  /** Run ps with these arguments and return its stdout; throws as `execFileSync` does. */
  runPs: (args: string[]) => string;
  readFile: (path: string) => string;
  readDir: (path: string) => string[];
  readLink: (path: string) => string;
}

const DEFAULT_IO: ListenerTableIo = {
  platform: process.platform,
  runLsof: (args) =>
    execFileSync("lsof", args, { encoding: "utf-8", timeout: 5_000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"] }),
  runPs: (args) =>
    execFileSync("ps", args, {
      encoding: "utf-8",
      timeout: 5_000,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, LC_ALL: "C" },
    }),
  readFile: (path) => readFileSync(path, "utf-8"),
  readDir: (path) => readdirSync(path),
  readLink: (path) => readlinkSync(path),
};

/**
 * Whether an lsof error is its "no socket matches" exit: status 1 with nothing
 * printed on either stream, not even whitespace. An exit of 1 that printed
 * anything is a failure.
 */
function lsofFoundNothing(err: any): boolean {
  return err?.status === 1 && String(err?.stdout ?? "") === "" && String(err?.stderr ?? "") === "";
}

/** The most characters of lsof's stderr a reason quotes, counted after escaping. */
const LSOF_SAID_MAX = 200;

/**
 * `: <the first non-blank line lsof printed on stderr>`, trimmed and escaped
 * for the terminal, or "" when stderr held no non-blank line. The quote stops
 * before the character whose escaped form would take it past LSOF_SAID_MAX
 * characters, so it never ends inside an escape.
 */
function lsofSaid(err: any): string {
  const line = String(err?.stderr ?? "").split("\n").map((l) => l.trim()).find((l) => l !== "") ?? "";
  let said = "";
  let shownChars = 0;
  for (const ch of line) {
    const shown = escapeTerminalText(ch);
    const width = [...shown].length;
    if (shownChars + width > LSOF_SAID_MAX) break;
    said += shown;
    shownChars += width;
  }
  return said === "" ? "" : `: ${said}`;
}

/** The processes the OS lists as LISTENING on TCP `port` (see the module comment). */
export function readTcpListenerPids(port: number, io: Partial<ListenerTableIo> = {}): ListenerRead {
  const full: ListenerTableIo = { ...DEFAULT_IO, ...io };
  return full.platform === "linux" ? readFromProc(port, full) : readFromLsof(port, full);
}

function readFromLsof(port: number, io: ListenerTableIo): ListenerRead {
  const command = `lsof ${lsofListenerArgs(port).join(" ")}`;
  let output: string;
  try {
    output = io.runLsof(lsofListenerArgs(port));
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      return {
        kind: "unavailable",
        reason: `lsof is not installed or not on PATH, and this check reads the listener table with \`${command}\``,
        remedy: "Install lsof or put it on PATH (macOS ships it as /usr/sbin/lsof), then re-run this command on the host where Harper runs.",
      };
    }
    if (lsofFoundNothing(err)) return { kind: "listeners", pids: [] };
    const how = err?.signal ? `was stopped by ${err.signal}` : `exited ${err?.status ?? err?.code ?? "abnormally"}`;
    return {
      kind: "unavailable",
      reason: `\`${command}\` ${how}${lsofSaid(err)}`,
      remedy: `Run \`${command}\` yourself to see why it fails, fix that, and re-run this command.`,
    };
  }
  const pids = parseLsofListenerPids(output);
  if (pids === null) {
    return { kind: "unavailable", reason: `\`${command}\` printed a pid line that is not a process id`, remedy: `Run \`${command}\` yourself and check its output.` };
  }
  return { kind: "listeners", pids };
}

function readFromProc(port: number, io: ListenerTableIo): ListenerRead {
  const inodes = new Set<string>();
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text: string;
    try {
      text = io.readFile(table);
    } catch (err: any) {
      // A host with IPv6 disabled has no tcp6 table; the IPv4 table is required.
      if (table === "/proc/net/tcp6" && err?.code === "ENOENT") continue;
      return {
        kind: "unavailable",
        reason: `this check reads the listener table from ${table}, which cannot be read (${err?.code ?? err?.message})`,
        remedy: "Run this command on a Linux host with /proc mounted, as the user that runs Harper.",
      };
    }
    const found = parseProcNetTcpListenInodes(text, port);
    if (found === null) {
      return { kind: "unavailable", reason: `${table} has a row this check cannot parse`, remedy: `Check ${table}; this check reads its LISTEN rows.` };
    }
    for (const inode of found) inodes.add(inode);
  }
  if (inodes.size === 0) return { kind: "listeners", pids: [] };

  const owners = findSocketOwners(inodes, io);
  if (!(owners instanceof Map)) return owners;
  const unowned = [...inodes].filter((inode) => !owners.has(inode));
  if (unowned.length > 0) {
    return {
      kind: "unavailable",
      reason: `TCP port ${port} has a listening socket (inode ${unowned.join(", ")}) whose owner could not be found or inspected in /proc/<pid>/fd (the process may have exited, or this user may not inspect it)`,
      remedy: LISTENER_VISIBILITY_REMEDY,
    };
  }
  const pids = new Set<number>();
  for (const set of owners.values()) for (const pid of set) pids.add(pid);
  return { kind: "listeners", pids: [...pids].sort((a, b) => a - b) };
}

/**
 * The processes holding each of `inodes`, found through the `socket:[<inode>]`
 * links under `/proc/<pid>/fd`. An inode no process this user may inspect holds
 * is absent from the map; the callers refuse it.
 */
function findSocketOwners(
  inodes: ReadonlySet<string>,
  io: Pick<ListenerTableIo, "readDir" | "readLink">,
): Map<string, Set<number>> | { kind: "unavailable"; reason: string; remedy: string } {
  const owners = new Map<string, Set<number>>();
  let entries: string[];
  try {
    entries = io.readDir("/proc");
  } catch (err: any) {
    return {
      kind: "unavailable",
      reason: `this check finds socket owners under /proc, which cannot be listed (${err?.code ?? err?.message})`,
      remedy: "Run this command on a Linux host with /proc mounted, as the user that runs Harper.",
    };
  }
  for (const entry of entries) {
    if (!/^[0-9]+$/.test(entry)) continue;
    let fds: string[];
    try {
      fds = io.readDir(`/proc/${entry}/fd`);
    } catch {
      continue; // a process this user may not inspect, or one that exited: its sockets stay unowned
    }
    for (const fd of fds) {
      let target: string;
      try {
        target = io.readLink(`/proc/${entry}/fd/${fd}`);
      } catch {
        continue;
      }
      const match = /^socket:\[([0-9]+)\]$/.exec(target);
      if (!match || !inodes.has(match[1])) continue;
      const set = owners.get(match[1]) ?? new Set<number>();
      set.add(Number(entry));
      owners.set(match[1], set);
    }
  }
  return owners;
}

/**
 * A process's birth identity: its pid plus its recorded start time. Two
 * processes that held the same pid one after the other are told apart when
 * their recorded start times differ.
 *   - Linux: field 22 (starttime, clock ticks since boot) of `/proc/<pid>/stat`.
 *   - every other platform: `ps -o lstart= -p <pid>` under `LC_ALL=C`, which
 *     records the start to the second, so two processes that reuse one pid
 *     within the same second are not told apart.
 */
export type BirthRead =
  | { kind: "birth"; id: string }
  | { kind: "unavailable"; reason: string; remedy: string };

/** The ps command line the non-Linux birth reader runs for `pid`. */
export function psStartArgs(pid: number): string[] {
  return ["-o", "lstart=", "-p", String(pid)];
}

/** `ps -o lstart=` under `LC_ALL=C`: `Tue Oct 13 06:46:06 2026`, with a space-padded day. */
const LSTART = /^[A-Z][a-z]{2} [A-Z][a-z]{2} [ 0-9][0-9] [0-9]{2}:[0-9]{2}:[0-9]{2} [0-9]{4}$/;

/** Parse `ps -o lstart=` output into a start time, or null when it is not one. */
export function parsePsLstart(output: string): string | null {
  const line = output.trim();
  return LSTART.test(line) ? line : null;
}

/** The birth identity of `pid` (see {@link BirthRead}). */
export function readProcessBirth(pid: number, io: Partial<ListenerTableIo> = {}): BirthRead {
  const full: ListenerTableIo = { ...DEFAULT_IO, ...io };
  if (full.platform === "linux") {
    const path = `/proc/${pid}/stat`;
    let stat: string;
    try {
      stat = full.readFile(path);
    } catch (err: any) {
      return {
        kind: "unavailable",
        reason: `the start time of process ${pid} cannot be read from ${path} (${err?.code ?? err?.message}); it may have exited`,
        remedy: "Re-run this command once the instance is running and not restarting.",
      };
    }
    const ticks = parseProcStatStartTime(stat);
    if (ticks === null) {
      return { kind: "unavailable", reason: `${path} has no start time this check can read`, remedy: `Check ${path}; this check reads its field 22.` };
    }
    return { kind: "birth", id: `${pid}@${ticks}` };
  }
  const command = `ps ${psStartArgs(pid).join(" ")}`;
  let output: string;
  try {
    output = full.runPs(psStartArgs(pid));
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      return {
        kind: "unavailable",
        reason: `ps is not installed or not on PATH, and this check reads a process's start time with \`${command}\``,
        remedy: "Put ps on PATH (macOS ships it as /bin/ps), then re-run this command.",
      };
    }
    return {
      kind: "unavailable",
      reason: `\`${command}\` found no start time (exit ${err?.status ?? err?.code ?? "abnormal"}); process ${pid} may have exited`,
      remedy: "Re-run this command once the instance is running and not restarting.",
    };
  }
  const started = parsePsLstart(output);
  if (started === null) {
    return { kind: "unavailable", reason: `\`${command}\` printed a start time this check cannot read`, remedy: `Run \`${command}\` yourself and check its output.` };
  }
  return { kind: "birth", id: `${pid}@${started}` };
}

// ─── Listening sockets with their bound address (flair#3232) ─────────────────
//
// The readers above name the processes listening on a port. The reader below
// also keeps each socket's bound local address and its family, so a caller can
// require a socket of the destination's family bound to the destination address
// (instance-listener-proof.ts also counts that family's wildcard, on Linux only).
// It reads several ports in one pass, and it runs lsof and ps by absolute path
// (LSOF_PATH, PS_PATH), never through a PATH lookup.

/** One LISTEN socket: its port, the process holding it, and the local address it is bound to. */
export interface ListenerSocket {
  port: number;
  pid: number;
  /** The bound address without brackets: `127.0.0.1`, `0.0.0.0` (IPv4 wildcard), `::1`, `::` (IPv6 wildcard). */
  address: string;
  family: 4 | 6;
}

/** What the listener table says about a set of TCP ports, socket by socket. */
export type ListenerSocketsRead =
  | { kind: "sockets"; sockets: ListenerSocket[] }
  | { kind: "unavailable"; reason: string; remedy: string };

/** The lsof the address-aware reader runs (macOS ships it here). */
export const LSOF_PATH = "/usr/sbin/lsof";
/** The ps the absolute-path process readers run (macOS ships it here). */
export const PS_PATH = "/bin/ps";

/** The I/O the address-aware reader and the absolute-path process readers use; tests replace parts of it. */
export interface AbsoluteToolIo {
  platform: NodeJS.Platform;
  /**
   * Run the program at absolute path `file` with `args` and return its stdout;
   * throws as `execFileSync` does, with the program's stdout and stderr on the error.
   */
  run: (file: string, args: string[]) => string;
  readFile: (path: string) => string;
  readDir: (path: string) => string[];
  readLink: (path: string) => string;
  /** The byte order of the address words in `/proc/net/tcp` and `tcp6`: the host's own. */
  endianness: "LE" | "BE";
}

export const ABSOLUTE_TOOL_IO: AbsoluteToolIo = {
  platform: process.platform,
  run: (file, args) => {
    if (!isAbsolute(file)) throw new Error(`refusing to run ${file}: this reader runs programs by absolute path only`);
    return execFileSync(file, args, {
      encoding: "utf-8",
      timeout: 5_000,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "pipe"],
      env: { LC_ALL: "C" },
    });
  },
  readFile: (path) => readFileSync(path, "utf-8"),
  readDir: (path) => readdirSync(path),
  readLink: (path) => readlinkSync(path),
  endianness: endianness(),
};

/** The lsof arguments that list the LISTEN sockets on `ports`, with each socket's type and name. */
export function lsofListenerSocketArgs(ports: readonly number[]): string[] {
  return ["-nP", `-iTCP:${ports.join(",")}`, "-sTCP:LISTEN", "-Fptn"];
}

/** An IPv6 address in its canonical compressed form, or null when it is not one. */
function canonicalIpv6(address: string): string | null {
  if (!isIPv6(address)) return null;
  try {
    return new URL(`http://[${address}]/`).hostname.slice(1, -1);
  } catch {
    return address.toLowerCase(); // a zone-qualified address (URL refuses it): kept as written, so it equals no destination address
  }
}

/** Parse an lsof socket name (`127.0.0.1:9926`, `[::1]:9926`, `*:9926`) of a socket of `family`. */
function parseLsofSocketName(name: string, family: 4 | 6): { address: string; port: number } | null {
  if (name.includes("->")) return null;
  const colon = name.lastIndexOf(":");
  if (colon <= 0) return null;
  const host = name.slice(0, colon);
  const portText = name.slice(colon + 1);
  if (!/^[0-9]{1,5}$/.test(portText)) return null;
  const port = Number(portText);
  if (port < 1 || port > 65535) return null;
  if (host === "*") return { address: family === 4 ? "0.0.0.0" : "::", port };
  if (family === 4) return isIPv4(host) ? { address: host, port } : null;
  if (!host.startsWith("[") || !host.endsWith("]")) return null;
  const address = canonicalIpv6(host.slice(1, -1));
  return address === null ? null : { address, port };
}

/**
 * Parse `lsof -Fptn` output into LISTEN sockets. A `p` line starts a process,
 * an `f` line a file, `t` gives the file's family (`IPv4`/`IPv6`) and `n` its
 * name; other field lines are ignored. A line that cannot be read makes the
 * whole output unusable (null): the caller refuses rather than guessing.
 */
export function parseLsofListenerSockets(output: string): ListenerSocket[] | null {
  const sockets: ListenerSocket[] = [];
  let pid: number | null = null;
  let type: string | null = null;
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    const value = line.slice(1);
    switch (line[0]) {
      case "p": {
        const parsed = Number(value);
        if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(parsed) || parsed <= 0) return null;
        pid = parsed;
        type = null;
        break;
      }
      case "f":
        type = null;
        break;
      case "t":
        type = value;
        break;
      case "n": {
        const family = type === "IPv4" ? 4 : type === "IPv6" ? 6 : null;
        if (pid === null || family === null) return null;
        const name = parseLsofSocketName(value, family);
        if (name === null) return null;
        sockets.push({ port: name.port, pid, address: name.address, family });
        break;
      }
    }
  }
  return sockets;
}

/** Decode a `/proc/net/tcp` (8 hex digits) or `tcp6` (32) local address written in `order`. */
export function decodeProcNetAddress(hex: string, family: 4 | 6, order: "LE" | "BE"): string | null {
  if (!/^[0-9A-Fa-f]+$/.test(hex) || hex.length !== (family === 4 ? 8 : 32)) return null;
  const bytes = Buffer.from(hex, "hex");
  if (order === "LE") for (let i = 0; i < bytes.length; i += 4) bytes.subarray(i, i + 4).reverse();
  if (family === 4) return [...bytes].join(".");
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) groups.push(bytes.readUInt16BE(i).toString(16));
  return canonicalIpv6(groups.join(":"));
}

/**
 * Parse one `/proc/net/tcp` (family 4) or `/proc/net/tcp6` (family 6) table
 * into its LISTEN (`0A`) rows on `ports`, each with its socket inode and bound
 * address. Inode 0 (no owning socket) is skipped. A row this check cannot read
 * makes the table unusable (null).
 */
export function parseProcNetTcpListenSockets(
  table: string,
  ports: readonly number[],
  family: 4 | 6,
  order: "LE" | "BE",
): Array<{ inode: string; port: number; address: string; family: 4 | 6 }> | null {
  const rows: Array<{ inode: string; port: number; address: string; family: 4 | 6 }> = [];
  for (const row of table.split("\n").slice(1)) {
    const cols = row.trim().split(/\s+/);
    if (cols.length === 1 && cols[0] === "") continue;
    if (cols.length < 10) return null;
    const colon = cols[1].lastIndexOf(":");
    if (colon < 0) return null;
    const portHex = cols[1].slice(colon + 1);
    if (!/^[0-9A-Fa-f]{4}$/.test(portHex)) return null;
    const port = Number.parseInt(portHex, 16);
    if (cols[3] !== "0A" || !ports.includes(port)) continue;
    if (!/^[0-9]+$/.test(cols[9])) return null;
    const address = decodeProcNetAddress(cols[1].slice(0, colon), family, order);
    if (address === null) return null;
    if (cols[9] !== "0") rows.push({ inode: cols[9], port, address, family });
  }
  return rows;
}

/**
 * The LISTEN sockets on `ports`, each with its owning process and bound
 * address, in one read: on Linux one pass over `/proc/net/tcp`, `tcp6` and
 * `/proc/<pid>/fd` (no external tool); elsewhere one `lsof` run, by absolute
 * path. The visibility limits in the module comment apply.
 */
export function readTcpListenerSockets(ports: readonly number[], io: Partial<AbsoluteToolIo> = {}): ListenerSocketsRead {
  const full: AbsoluteToolIo = { ...ABSOLUTE_TOOL_IO, ...io };
  return full.platform === "linux" ? readSocketsFromProc(ports, full) : readSocketsFromLsof(ports, full);
}

function readSocketsFromLsof(ports: readonly number[], io: AbsoluteToolIo): ListenerSocketsRead {
  const args = lsofListenerSocketArgs(ports);
  const command = `${LSOF_PATH} ${args.join(" ")}`;
  let output: string;
  try {
    output = io.run(LSOF_PATH, args);
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      return {
        kind: "unavailable",
        reason: `${LSOF_PATH} does not exist, and this check reads the listener table with \`${command}\` (never a PATH lookup)`,
        remedy: `Run this command on a host with lsof at ${LSOF_PATH} (macOS ships it there), or on Linux, which reads /proc.`,
      };
    }
    if (lsofFoundNothing(err)) return { kind: "sockets", sockets: [] };
    const how = err?.signal ? `was stopped by ${err.signal}` : `exited ${err?.status ?? err?.code ?? "abnormally"}`;
    return {
      kind: "unavailable",
      reason: `\`${command}\` ${how}${lsofSaid(err)}`,
      remedy: `Run \`${command}\` yourself to see why it fails, fix that, and re-run this command.`,
    };
  }
  const sockets = parseLsofListenerSockets(output);
  if (sockets === null) {
    return { kind: "unavailable", reason: `\`${command}\` printed a line this check cannot read`, remedy: `Run \`${command}\` yourself and check its output.` };
  }
  return { kind: "sockets", sockets: sockets.filter((s) => ports.includes(s.port)) };
}

function readSocketsFromProc(ports: readonly number[], io: AbsoluteToolIo): ListenerSocketsRead {
  const rows: Array<{ inode: string; port: number; address: string; family: 4 | 6 }> = [];
  for (const [table, family] of [["/proc/net/tcp", 4], ["/proc/net/tcp6", 6]] as const) {
    let text: string;
    try {
      text = io.readFile(table);
    } catch (err: any) {
      // A host with IPv6 disabled has no tcp6 table; the IPv4 table is required.
      if (table === "/proc/net/tcp6" && err?.code === "ENOENT") continue;
      return {
        kind: "unavailable",
        reason: `this check reads the listener table from ${table}, which cannot be read (${err?.code ?? err?.message})`,
        remedy: "Run this command on a Linux host with /proc mounted, as the user that runs Harper.",
      };
    }
    const found = parseProcNetTcpListenSockets(text, ports, family, io.endianness);
    if (found === null) {
      return { kind: "unavailable", reason: `${table} has a row this check cannot parse`, remedy: `Check ${table}; this check reads its LISTEN rows.` };
    }
    rows.push(...found);
  }
  if (rows.length === 0) return { kind: "sockets", sockets: [] };

  const owners = findSocketOwners(new Set(rows.map((r) => r.inode)), io);
  if (!(owners instanceof Map)) return owners;
  const unowned = rows.filter((r) => !owners.has(r.inode));
  if (unowned.length > 0) {
    return {
      kind: "unavailable",
      reason: `TCP port ${unowned[0].port} has a listening socket (inode ${unowned[0].inode}) whose owner could not be found or inspected in /proc/<pid>/fd (the process may have exited, or this user may not inspect it)`,
      remedy: LISTENER_VISIBILITY_REMEDY,
    };
  }
  const sockets: ListenerSocket[] = [];
  for (const row of rows) {
    for (const pid of [...owners.get(row.inode)!].sort((a, b) => a - b)) {
      sockets.push({ port: row.port, pid, address: row.address, family: row.family });
    }
  }
  return { kind: "sockets", sockets };
}

/**
 * A process's birth identity, as {@link readProcessBirth} reads it, through
 * {@link AbsoluteToolIo}: Linux reads `/proc/<pid>/stat`; elsewhere it runs
 * `ps -o lstart= -p <pid>` at {@link PS_PATH}.
 */
export function readProcessBirthAbsolute(pid: number, io: Partial<AbsoluteToolIo> = {}): BirthRead {
  const full: AbsoluteToolIo = { ...ABSOLUTE_TOOL_IO, ...io };
  if (full.platform === "linux") return readProcessBirth(pid, { platform: "linux", readFile: full.readFile });
  const args = psStartArgs(pid);
  const command = `${PS_PATH} ${args.join(" ")}`;
  let output: string;
  try {
    output = full.run(PS_PATH, args);
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      return {
        kind: "unavailable",
        reason: `${PS_PATH} does not exist, and this check reads a process's start time with \`${command}\` (never a PATH lookup)`,
        remedy: `Run this command on a host with ps at ${PS_PATH} (macOS ships it there), or on Linux, which reads /proc.`,
      };
    }
    return {
      kind: "unavailable",
      reason: `\`${command}\` found no start time (exit ${err?.status ?? err?.code ?? "abnormal"}); process ${pid} may have exited`,
      remedy: "Re-run this command once the instance is running and not restarting.",
    };
  }
  const started = parsePsLstart(output);
  if (started === null) {
    return { kind: "unavailable", reason: `\`${command}\` printed a start time this check cannot read`, remedy: `Run \`${command}\` yourself and check its output.` };
  }
  return { kind: "birth", id: `${pid}@${started}` };
}

/**
 * A process's command line: `/proc/<pid>/cmdline` on Linux (NUL-separated),
 * elsewhere `ps -p <pid> -o command=` at {@link PS_PATH}. Null when it cannot
 * be read or is empty.
 */
export function readProcessCommandLineAbsolute(pid: number, io: Partial<AbsoluteToolIo> = {}): string | null {
  const full: AbsoluteToolIo = { ...ABSOLUTE_TOOL_IO, ...io };
  try {
    const text = full.platform === "linux"
      ? full.readFile(`/proc/${pid}/cmdline`)
      : full.run(PS_PATH, ["-p", String(pid), "-o", "command="]);
    const trimmed = full.platform === "linux" ? text.replace(/\u0000+$/, "") : text.trim();
    return trimmed === "" ? null : trimmed;
  } catch {
    return null;
  }
}
