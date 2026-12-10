/**
 * http-listener-owner.ts — after a start path's readiness wait succeeds, decide
 * whether the process listening on the configured HTTP endpoint is this
 * instance's Harper (flair#3324).
 *
 * The listener set comes from src/lib/listener-table.ts (the product reader:
 * `/proc` on Linux, lsof elsewhere), filtered to the sockets that can receive
 * the address a client dials: the exact address, that family's wildcard on
 * either platform, and a dual-stack `::` socket for an IPv4 dial once IPv4
 * reachability is confirmed. Nothing here signals a process and nothing is
 * persisted. This owner matcher is wider than the credential proof's
 * `socketAccepts`, which stays strict.
 *
 * Outcomes:
 *   - own pid in the set: OK; a foreign listener alongside it is not a start
 *     failure (doctor reports it as a WARN with both sockets);
 *   - own pid absent from a non-empty set: the set's pids hold the endpoint;
 *   - the set is empty and a TCP connect to the endpoint succeeds: UNAVAILABLE,
 *     never "no listener" — the holder is outside this user's view;
 *   - the set is empty and the connect is refused: no listener;
 *   - the table cannot be read, or the expected pid is unreadable: UNAVAILABLE.
 *
 * The limits are the reader's: a listener in another network namespace or
 * container, or one this user may not inspect, is absent or unnamed.
 */
import { createConnection } from "node:net";
import { escapeTerminalText } from "./terminal-text.js";
import {
  readProcessCommandLineAbsolute,
  readTcpListenerSockets,
  type AbsoluteToolIo,
  type ListenerSocket,
  type ListenerSocketsRead,
} from "./listener-table.js";

/** The HTTP endpoint a client dials: the configured bind host and port. */
export interface HttpListenerEndpoint {
  /** The configured bind host, without brackets (`127.0.0.1`, `0.0.0.0`, `::`). */
  host: string;
  port: number;
}

/** What the listener table says about the endpoint and this instance's Harper. */
export type HttpListenerStep =
  | { kind: "own"; pid: number; foreign?: ListenerSocket[]; proven?: boolean }
  | { kind: "foreign"; port: number; holderPids: number[]; ownPid: number | null; holderCommands?: Record<number, string | null> }
  | { kind: "no-listener"; port: number }
  | { kind: "unavailable"; reason: string; remedy?: string };

export type HttpListenerOwnerVerdict =
  | { kind: "own"; pid: number; foreign: ListenerSocket[]; proven?: boolean }
  | { kind: "foreign"; port: number; holderPids: number[]; ownPid: number | null; holderCommands?: Record<number, string | null> }
  | { kind: "no-listener"; port: number }
  | { kind: "unavailable"; reason: string; remedy?: string };

/** The I/O the decision uses; tests replace parts of it. */
export interface HttpListenerOwnerIo extends Partial<AbsoluteToolIo> {
  /** Replace the listener-table read (a test seam that cannot inject io). */
  listeners?: (ports: readonly number[], io: Partial<AbsoluteToolIo>) => ListenerSocketsRead;
  /** Whether a TCP connect to the endpoint is accepted; default is a real connect. */
  connect?: (endpoint: HttpListenerEndpoint, timeoutMs: number) => Promise<boolean>;
  /** The command line shown for a foreign holder; default reads /proc or ps. */
  commandLine?: (pid: number, io: Partial<AbsoluteToolIo>) => string | null;
}

/** Thrown when the configured HTTP endpoint is held by another process or by nothing. */
export class HttpListenerOwnershipError extends Error {
  readonly verdict: HttpListenerOwnerVerdict;
  readonly flairFriendly = true;

  constructor(message: string, verdict: HttpListenerOwnerVerdict) {
    super(message);
    this.name = "HttpListenerOwnershipError";
    this.verdict = verdict;
  }
}

/** Test seam: replace the listener-table read (an in-process CLI test cannot inject io). */
let readForTests: ((ports: readonly number[], io?: Partial<AbsoluteToolIo>) => ListenerSocketsRead) | null = null;

export function setHttpListenerOwnerReadForTests(
  read: ((ports: readonly number[], io?: Partial<AbsoluteToolIo>) => ListenerSocketsRead) | null,
): void {
  readForTests = read;
}

/** Test seam: replace the TCP connect probe. */
let connectForTests: ((endpoint: HttpListenerEndpoint, timeoutMs: number) => Promise<boolean>) | null = null;

export function setHttpListenerOwnerConnectForTests(
  connect: ((endpoint: HttpListenerEndpoint, timeoutMs: number) => Promise<boolean>) | null,
): void {
  connectForTests = connect;
}

/** The address a client dials for a wildcard bind host: its loopback. */
function dialAddress(host: string): { address: string; family: 4 | 6 } {
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (bare === "0.0.0.0" || bare === "") return { address: "127.0.0.1", family: 4 };
  if (bare === "::" || bare === "0:0:0:0:0:0:0:0") return { address: "::1", family: 6 };
  return { address: bare, family: bare.includes(":") ? 6 : 4 };
}

/** The wildcard address of a family. */
function wildcardOf(family: 4 | 6): string {
  return family === 4 ? "0.0.0.0" : "::";
}

/**
 * Whether `socket` can receive a connection dialed to `dial`: the exact
 * address, or the same family's wildcard, on either platform. A dual-stack
 * `::` socket can also receive an IPv4 dial, but only when IPv4 reachability
 * is confirmed (`ipv4Reachable`); pass null when that check does not apply.
 */
async function ownerSocketAccepts(
  socket: ListenerSocket,
  dial: { address: string; family: 4 | 6 },
  ipv4Reachable: (() => Promise<boolean>) | null,
): Promise<boolean> {
  if (socket.family === dial.family) {
    return socket.address === dial.address || socket.address === wildcardOf(socket.family);
  }
  if (dial.family === 4 && socket.family === 6 && socket.address === wildcardOf(6)) {
    return ipv4Reachable === null ? false : await ipv4Reachable();
  }
  return false;
}

/** A real TCP connect: true when the endpoint accepts, false when it refuses. */
export function connectToHttpEndpoint(endpoint: HttpListenerEndpoint, timeoutMs = 500): Promise<boolean> {
  const dial = dialAddress(endpoint.host);
  return new Promise((resolve) => {
    const socket = createConnection({ host: dial.address, port: endpoint.port, family: dial.family });
    let settled = false;
    const finish = (accepted: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(accepted);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/**
 * Decide who holds the configured HTTP endpoint. `ownPid` is the pid the start
 * path holds (spawned child, launchd job pid, systemd MainPID) or the recorded
 * pid when it holds none; null means it could not be read, which is UNAVAILABLE,
 * never a mismatch.
 */
export async function decideHttpListenerOwner(
  endpoint: HttpListenerEndpoint,
  ownPid: number | null,
  io: HttpListenerOwnerIo = {},
): Promise<HttpListenerOwnerVerdict> {
  const { connect, commandLine, listeners, ...tableIo } = io;
  const read = (listeners ?? readForTests ?? readTcpListenerSockets)([endpoint.port], tableIo);
  if (read.kind === "unavailable") {
    return { kind: "unavailable", reason: read.reason, remedy: read.remedy };
  }
  if (ownPid === null) {
    return {
      kind: "unavailable",
      reason: `the pid of this instance's Harper could not be read`,
      remedy: "Make the instance's hdb.pid readable, then run 'flair doctor'.",
    };
  }
  const probe = connectForTests ?? connect;
  const dial = dialAddress(endpoint.host);
  let ipv4Probe: Promise<boolean> | null = null;
  const ipv4Reachable = (): Promise<boolean> => {
    if (ipv4Probe === null) {
      ipv4Probe = (probe ?? connectToHttpEndpoint)({ host: dial.address, port: endpoint.port }, 500);
    }
    return ipv4Probe;
  };
  const accepts: ListenerSocket[] = [];
  for (const socket of read.sockets) {
    if (socket.port !== endpoint.port) continue;
    if (await ownerSocketAccepts(socket, dial, dial.family === 4 ? ipv4Reachable : null)) accepts.push(socket);
  }
  const pids = [...new Set(accepts.map((socket) => socket.pid))].sort((a, b) => a - b);
  if (pids.length === 0) {
    const accepted = await (probe ?? connectToHttpEndpoint)(endpoint, 500);
    if (accepted) {
      return {
        kind: "unavailable",
        reason: `a TCP connection to HTTP port ${endpoint.port} succeeded, but no listening process could be attributed to it`,
        remedy: "Run this command where it can inspect the process serving that port (as the user that owns it, or with its container's namespace).",
      };
    }
    return { kind: "no-listener", port: endpoint.port };
  }
  if (pids.includes(ownPid)) {
    return { kind: "own", pid: ownPid, foreign: accepts.filter((socket) => socket.pid !== ownPid) };
  }
  return { kind: "foreign", port: endpoint.port, holderPids: pids, ownPid };
}

/** `host:port` for one raw listener socket, for a doctor WARN. */
export function describeListenerSocket(socket: ListenerSocket): string {
  const host = socket.family === 6 ? `[${socket.address}]` : socket.address;
  return `${host}:${socket.port} (pid ${socket.pid}, IPv${socket.family})`;
}

/** The maximum a holder's command line occupies in a one-line message. */
const HOLDER_COMMAND_LIMIT = 120;

/** One safe, bounded line for a holder's command line. */
export function formatHolderCommand(command: string): string {
  const escaped = escapeTerminalText(command.replace(/\u0000/g, " "));
  return escaped.length > HOLDER_COMMAND_LIMIT
    ? `${escaped.slice(0, HOLDER_COMMAND_LIMIT - 3)}...`
    : escaped;
}

/** The holder sentence shared by the start message and the pre-start disagreement detail. */
export function formatHttpListenerHolder(
  port: number,
  holderPids: readonly number[],
  ownPid: number | null,
  commandFor: (pid: number) => string | null = () => null,
): string {
  const holders = holderPids.map((pid) => {
    const command = commandFor(pid);
    return `process ${pid} (${command === null ? "(exited)" : formatHolderCommand(command)})`;
  });
  const own = ownPid === null ? "this instance's Harper" : `this instance's Harper (pid ${ownPid})`;
  return `HTTP port ${port} is held by ${holders.join(", ")}, not ${own}.`;
}

/**
 * The operator line for a start failure, or null for a non-failure outcome.
 * `dataDir` is used only for the log hint in the no-listener remedy.
 */
export function formatHttpListenerOwnerMessage(
  verdict: HttpListenerOwnerVerdict,
  opts: {
    dataDir?: string;
    ownPid?: number | null;
    commandFor?: (pid: number) => string | null;
    io?: Partial<AbsoluteToolIo>;
  } = {},
): string | null {
  switch (verdict.kind) {
    case "own":
      // A foreign listener alongside this instance's own is not a start
      // failure; doctor reports it with both sockets.
      return null;
    case "foreign": {
      const commandFor = opts.commandFor
        ?? ((pid: number) => readProcessCommandLineAbsolute(pid, opts.io ?? {}));
      const holder = formatHttpListenerHolder(verdict.port, verdict.holderPids, verdict.ownPid, commandFor);
      return `${holder} Stop that process or choose another port, then run 'flair restart'.`;
    }
    case "no-listener":
      return `Nothing is listening on Flair's HTTP port ${verdict.port} after it reported healthy. `
        + `Check ${opts.dataDir ? `${opts.dataDir}/log/hdb.log` : "its hdb.log"}, then run 'flair doctor'.`;
    case "unavailable":
      return `Could not verify which process listens on Flair's HTTP port (${verdict.reason}). `
        + `The start continues. ${verdict.remedy ?? "Run 'flair doctor'."}`;
  }
}

/** The detail a pre-start disagreement adds when the listener table attributes the port. */
export function formatHttpListenerHolderDetail(port: number, holderPids: readonly number[], ownPid: number | null, commandFor?: (pid: number) => string | null): string {
  return ` ${formatHttpListenerHolder(port, holderPids, ownPid, commandFor)}`;
}
