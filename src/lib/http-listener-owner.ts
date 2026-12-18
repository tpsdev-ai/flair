/**
 * http-listener-owner.ts — after a start path's readiness wait succeeds,
 * decide whether the process listening on the HTTP address that wait dialled
 * is this instance's Harper (flair#3324).
 *
 * The listener set comes from src/lib/listener-table.ts (the product reader:
 * `/proc` on Linux, lsof elsewhere), filtered to the sockets that can receive
 * a connection to the exact `{ address, family }` the readiness wait dialled:
 * the same address, that family's wildcard, and, for an IPv4 dial that no IPv4
 * socket on the port accepts, a `::` socket once an IPv4 connection to the
 * port succeeds. The dialled address is an input, never
 * derived from the configured bind host. The ownership check signals no
 * process and persists nothing.
 *
 * Start outcomes:
 *   - own pid in the set: OK; a foreign listener alongside it is not a start
 *     failure;
 *   - known own pid absent from the non-empty set of processes listening on
 *     the dialled address: foreign-holder failure;
 *   - with a readable table and a known own pid, no socket on the port and a
 *     refused TCP probe: no-listener failure; the error names no holder;
 *   - no attributed listener and an accepted connection, a timed-out probe
 *     or a probe error other than refusal, sockets that do not accept the dial, an
 *     unreadable table, or no known own pid: UNAVAILABLE — the owner check
 *     prints one line and the start continues, never a claim that nothing listens.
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

/** The HTTP endpoint: the port a connection is dialled to. */
export interface HttpListenerEndpoint {
  port: number;
}

/** An expected HTTP owner pid, or the reason it could not be established. */
export type ExpectedHttpOwnerPid =
  | { kind: "verified"; pid: number }
  | { kind: "unverified"; reason: string };

/** The exact address a readiness wait dialled. */
export interface ListenerDial {
  address: string;
  family: 4 | 6;
}

/** The address the start paths' readiness waits dial. */
export const HTTP_READINESS_DIAL: ListenerDial = { address: "127.0.0.1", family: 4 };

/** What a TCP connection to the dialled endpoint did. */
export type ListenerProbe = "accepted" | "refused" | "unverified";

export type HttpListenerOwnerVerdict =
  | { kind: "own"; pid: number; foreign: ListenerSocket[] }
  | { kind: "foreign"; port: number; holderPids: number[]; ownPid: number | null }
  | { kind: "no-listener"; port: number }
  | { kind: "unavailable"; reason: string; remedy?: string };

/** The I/O the decision uses; tests replace parts of it. */
export interface HttpListenerOwnerIo extends Partial<AbsoluteToolIo> {
  /** Replace the listener-table read (a test seam that cannot inject io). */
  listeners?: (ports: readonly number[], io: Partial<AbsoluteToolIo>) => ListenerSocketsRead;
  /** How a TCP connection to the dialled endpoint behaves; default is a real connect. */
  connect?: (dial: ListenerDial, port: number, timeoutMs: number) => Promise<ListenerProbe>;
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

/** Test seam: replace the TCP probe. */
let connectForTests: ((dial: ListenerDial, port: number, timeoutMs: number) => Promise<ListenerProbe>) | null = null;

export function setHttpListenerOwnerConnectForTests(
  connect: ((dial: ListenerDial, port: number, timeoutMs: number) => Promise<ListenerProbe>) | null,
): void {
  connectForTests = connect;
}

/** The wildcard address of a family. */
function wildcardOf(family: 4 | 6): string {
  return family === 4 ? "0.0.0.0" : "::";
}

/**
 * Whether `socket` can receive a connection dialled to `dial`: the exact
 * address, or the same family's wildcard, on either platform. A dual-stack
 * `::` socket can also receive an IPv4 dial, but only when no family-4 socket
 * on the port accepts that dial (`ipv4SocketAcceptsDial` is false) and an IPv4
 * connection to the port succeeds (`ipv4Reachable`); pass null for the probe
 * when that check does not apply.
 */
async function ownerSocketAccepts(
  socket: ListenerSocket,
  dial: ListenerDial,
  ipv4SocketAcceptsDial: boolean,
  ipv4Reachable: (() => Promise<boolean>) | null,
): Promise<boolean> {
  if (socket.family === dial.family) {
    return socket.address === dial.address || socket.address === wildcardOf(socket.family);
  }
  if (dial.family === 4 && socket.family === 6 && socket.address === wildcardOf(6)) {
    if (ipv4SocketAcceptsDial) return false;
    return ipv4Reachable === null ? false : await ipv4Reachable();
  }
  return false;
}

/**
 * A real TCP connection: accepted when the endpoint accepts, refused only for
 * ECONNREFUSED, and unverified for a timeout or any other socket error.
 */
export function probeHttpEndpoint(
  dial: ListenerDial,
  port: number,
  timeoutMs = 500,
  connect: typeof createConnection = createConnection,
): Promise<ListenerProbe> {
  return new Promise((resolve) => {
    const socket = connect({ host: dial.address, port, family: dial.family });
    let settled = false;
    const finish = (result: ListenerProbe) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs, () => finish("unverified"));
    socket.once("connect", () => finish("accepted"));
    socket.once("error", (error: NodeJS.ErrnoException) => {
      finish(error.code === "ECONNREFUSED" ? "refused" : "unverified");
    });
  });
}

/**
 * Decide who holds the configured HTTP endpoint. `dial` is the address the
 * readiness wait dialled. `ownPid` is a spawned child pid, launchd job pid,
 * systemd MainPID, or init's recorded pid; null means no pid is known, which is
 * UNAVAILABLE, never a mismatch.
 */
export async function decideHttpListenerOwner(
  endpoint: HttpListenerEndpoint,
  dial: ListenerDial,
  ownPid: number | null,
  io: HttpListenerOwnerIo = {},
): Promise<HttpListenerOwnerVerdict> {
  const { connect, listeners, ...tableIo } = io;
  const read = (listeners ?? readForTests ?? readTcpListenerSockets)([endpoint.port], tableIo);
  if (read.kind === "unavailable") {
    return { kind: "unavailable", reason: read.reason, remedy: read.remedy };
  }
  if (ownPid === null) {
    return {
      kind: "unavailable",
      reason: `no pid is known for this instance's Harper: the service manager reported none, or the recorded pid could not be read`,
      remedy: "Check that Flair's service is running and that the instance's hdb.pid is readable, then start Flair again.",
    };
  }
  const probe = connectForTests ?? connect ?? probeHttpEndpoint;
  let ipv4Probe: Promise<ListenerProbe> | null = null;
  const ipv4Reachable = async (): Promise<boolean> => {
    if (ipv4Probe === null) ipv4Probe = probe(HTTP_READINESS_DIAL, endpoint.port, 500);
    return (await ipv4Probe) === "accepted";
  };
  const portSockets = read.sockets.filter((socket) => socket.port === endpoint.port);
  const ipv4SocketAcceptsDial = dial.family === 4
    && portSockets.some((socket) => socket.family === 4
      && (socket.address === dial.address || socket.address === wildcardOf(4)));
  const accepts: ListenerSocket[] = [];
  for (const socket of portSockets) {
    if (await ownerSocketAccepts(socket, dial, ipv4SocketAcceptsDial, dial.family === 4 ? ipv4Reachable : null)) accepts.push(socket);
  }
  const pids = [...new Set(accepts.map((socket) => socket.pid))].sort((a, b) => a - b);
  if (pids.length === 0) {
    const onPort = read.sockets.filter((socket) => socket.port === endpoint.port);
    if (onPort.length > 0) {
      return {
        kind: "unavailable",
        reason: `the listener table shows ${onPort.length} socket(s) on port ${endpoint.port}, none of which accepts the dialled ${dial.address}`,
        remedy: "Check which address the instance is bound to, then run 'flair restart'.",
      };
    }
    const result = await probe(dial, endpoint.port, 500);
    if (result === "accepted") {
      return {
        kind: "unavailable",
        reason: `a TCP connection to HTTP port ${endpoint.port} succeeded, but no listening process could be attributed to it`,
        remedy: "Run this command where it can inspect the process serving that port (as the user that owns it, or with its container's namespace).",
      };
    }
    if (result === "refused") return { kind: "no-listener", port: endpoint.port };
    return {
      kind: "unavailable",
      reason: `the TCP probe to ${dial.address}:${endpoint.port} timed out or failed before the endpoint answered`,
      remedy: "Check the instance's log, then run 'flair restart'.",
    };
  }
  if (pids.includes(ownPid)) {
    return { kind: "own", pid: ownPid, foreign: accepts.filter((socket) => socket.pid !== ownPid) };
  }
  return { kind: "foreign", port: endpoint.port, holderPids: pids, ownPid };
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

/** The holder sentence in the foreign-holder start-failure message. */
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
 * The operator line for a start failure, or null for the non-failure `own`
 * outcome. `unavailable` is a non-failure that still returns a line: the
 * caller prints it once and the start continues. `dataDir` is used only for
 * the log hint in the no-listener message.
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
      // A foreign listener alongside this instance's own is not a start failure.
      return null;
    case "foreign": {
      const commandFor = opts.commandFor
        ?? ((pid: number) => readProcessCommandLineAbsolute(pid, opts.io ?? {}));
      const holder = formatHttpListenerHolder(verdict.port, verdict.holderPids, verdict.ownPid, commandFor);
      return `${holder} Stop that process or choose another port, then run 'flair restart'.`;
    }
    case "no-listener":
      return `Nothing is listening on Flair's HTTP port ${verdict.port} after it reported healthy. `
        + `Check hdb.log in ${opts.dataDir ? `the logging root configured for the instance at ${opts.dataDir}` : "Harper's configured logging root"}, then run 'flair restart'.`;
    case "unavailable":
      return `Could not verify which process listens on Flair's HTTP port (${verdict.reason}). `
        + `The start continues. ${verdict.remedy ?? ""}`.trimEnd();
  }
}
