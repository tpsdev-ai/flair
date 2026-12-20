/**
 * instance-listener-proof.ts — the credential-free check that a loopback HTTP
 * endpoint and a loopback ops endpoint are served by one running process with
 * a recognized Harper command line, listening on each address a send will
 * connect to (on Linux, also on the wildcard of that address's family)
 * (flair#3232). It sends nothing to either endpoint.
 *
 * {@link proveInstanceListeners} (once per command):
 *   1. reads the OS listener table for both ports in one read
 *      (`readTcpListenerSockets`: `/proc` on Linux, `/usr/sbin/lsof` elsewhere)
 *      and requires, on each port, exactly one listening process, one of whose
 *      sockets counts for the endpoint's address ({@link socketAccepts}): the
 *      address and its family are kept, not only the port. A socket bound to
 *      its family's wildcard (`0.0.0.0`, `::`) counts only on Linux; on every
 *      other platform (macOS included) only a socket bound to the endpoint's
 *      exact address counts. The platform is the one the listener-table read
 *      uses (`AbsoluteToolIo.platform`);
 *   2. requires the two listeners to be one pid (when they are two, it first
 *      refuses one whose command line is not a recognized Harper one), and
 *      reads that pid's birth identity (pid plus start time: `/proc/<pid>/stat`
 *      on Linux, `/bin/ps -o lstart=` elsewhere);
 *   3. then requires its command line to be a recognized Harper one
 *      (`isHarperProcessCommandLine`), so a port forwarder such as docker-proxy
 *      or ssh -L is refused;
 *   4. reads the listener table and the birth identity again and requires the
 *      same pid on both ports and an unchanged birth identity, so the
 *      command-line check falls between the two birth reads.
 * {@link recheckInstanceListeners} (before each send): one listener-table read
 * for both ports, the same per-port rule against the proven pid, and one birth
 * read compared with the proven birth.
 *
 * What it does not establish: the check reads OS state and the send connects
 * afterwards, so a listener that changes between the last read and the connect
 * is not detected. It reads only the listeners this CLI may see (see
 * listener-table.ts). A command line shows how a process was started, not what
 * it is, and nothing here is a cryptographic identity of the instance. The
 * macOS start time is recorded to the second.
 */
import { isHarperProcessCommandLine } from "./daemon-liveness.js";
import {
  ABSOLUTE_TOOL_IO,
  LISTENER_VISIBILITY_REMEDY,
  readProcessBirthAbsolute,
  readProcessCommandLineAbsolute,
  readTcpListenerSockets,
  type AbsoluteToolIo,
  type ListenerSocket,
} from "./listener-table.js";

/** A loopback endpoint a send connects to: a literal address, never a host name. */
export interface LoopbackEndpoint {
  label: "HTTP" | "ops";
  /** The origin a send connects to: `http://127.0.0.1:9926`, `http://[::1]:9926`. */
  origin: string;
  port: number;
  /** The address a send connects to, without brackets. */
  address: string;
  family: 4 | 6;
}

/** Why the check could not prove the pair: who, in what state, and what to do. */
export interface ListenerRefusal {
  kind: "unproven";
  actor: string;
  state: string;
  remedy: string;
  /** Set when no listener this CLI can see holds the endpoint's port. */
  unserved?: "HTTP" | "ops";
}

export type ListenerProof =
  | { kind: "proven"; pid: number; birth: string; http: LoopbackEndpoint; ops: LoopbackEndpoint }
  | ListenerRefusal;

const RESTARTING_REMEDY = "Re-run this command once the instance is running and not restarting.";

/** The wildcard address of a family: `0.0.0.0` for IPv4, `::` for IPv6. */
function wildcardOf(family: 4 | 6): string {
  return family === 4 ? "0.0.0.0" : "::";
}

/**
 * Whether a LISTEN socket counts for `endpoint`'s address on `platform`: it has
 * the endpoint's family and is bound to that exact address, or, on Linux only,
 * to that family's wildcard (`0.0.0.0`, `::`). A socket of the other family
 * never counts. Why it splits by platform: on Linux the listener table lists
 * every socket in this CLI's network namespace, and a socket whose owner
 * cannot be inspected already refuses the whole read; on every other platform
 * (macOS included) `lsof` may omit sockets the caller cannot inspect, so a
 * wildcard listener there cannot prove it is the only listener that would
 * receive the connection.
 */
export function socketAccepts(
  socket: Pick<ListenerSocket, "address" | "family">,
  endpoint: Pick<LoopbackEndpoint, "address" | "family">,
  platform: NodeJS.Platform,
): boolean {
  if (socket.family !== endpoint.family) return false;
  if (socket.address === endpoint.address) return true;
  return platform === "linux" && socket.address === wildcardOf(socket.family);
}

function refusal(actor: string, state: string, remedy: string): ListenerRefusal {
  return { kind: "unproven", actor, state, remedy };
}

function describeSockets(sockets: ListenerSocket[]): string {
  const seen = [...new Set(sockets.map((s) => `${s.address} (IPv${s.family})`))];
  return seen.join(", ");
}

/**
 * The remedy for a listener that is not bound to `endpoint`'s exact address.
 * An ops listener can be bound to the endpoint's address; Flair's own HTTP
 * bind accepts only `127.0.0.1` or a wildcard (http-bind.ts), so the HTTP
 * remedy names that default and the address it serves. An instance configured
 * outside Flair keeps the generic exact-address advice in the fallback refusal.
 */
function bindExactlyRemedy(endpoint: LoopbackEndpoint): string {
  const a = endpoint.address;
  if (endpoint.label === "ops") {
    return `Bind that instance's ops listener to ${a} and restart it, then point this command at ${a}.`;
  }
  return "Bind Harper's HTTP listener to 127.0.0.1 and point this command at 127.0.0.1, then re-run it.";
}

/**
 * The one pid listening on `endpoint.port` with a socket that accepts its
 * address on `platform` ({@link socketAccepts}), or a refusal.
 */
function soleAcceptingListener(sockets: ListenerSocket[], endpoint: LoopbackEndpoint, platform: NodeJS.Platform): number | ListenerRefusal {
  const onPort = sockets.filter((s) => s.port === endpoint.port);
  const pids = [...new Set(onPort.map((s) => s.pid))].sort((a, b) => a - b);
  const where = `${endpoint.label} port ${endpoint.port}`;
  if (pids.length === 0) {
    return {
      ...refusal(where, "has no listening process this CLI can see",
        `Start the instance that serves ${where}, or point this command at the port it serves. ${LISTENER_VISIBILITY_REMEDY}`),
      unserved: endpoint.label,
    };
  }
  if (pids.length > 1) {
    return refusal(where, `has several listening processes (${pids.join(", ")}), so the one serving it cannot be named`,
      `Stop every listener on ${where} but Harper's own, then re-run this command.`);
  }
  if (!onPort.some((s) => socketAccepts(s, endpoint, platform))) {
    const wildcard = wildcardOf(endpoint.family);
    const otherFamily = endpoint.family === 4 ? 6 : 4;
    const otherWildcard = wildcardOf(otherFamily);
    if (onPort.every((s) => s.family === otherFamily && s.address === otherWildcard)) {
      return refusal(`process ${pids[0]}, listening on ${where}`,
        `is bound to the IPv${otherFamily} wildcard (${otherWildcard}); this command connects to ${endpoint.address} over IPv${endpoint.family}, and the IPv${otherFamily} wildcard is not accepted for it`,
        bindExactlyRemedy(endpoint));
    }
    if (onPort.some((s) => s.family === endpoint.family && s.address === wildcard)) {
      return refusal(`process ${pids[0]}, listening on ${where}`,
        `is bound to the IPv${endpoint.family} wildcard (${wildcard}); on this platform (${platform}) only a listener bound to ${endpoint.address} exactly is accepted, and this command connects to ${endpoint.address} (IPv${endpoint.family})`,
        bindExactlyRemedy(endpoint));
    }
    const accepts = platform === "linux" ? `${endpoint.address} or the IPv${endpoint.family} wildcard` : `${endpoint.address} exactly`;
    return refusal(`process ${pids[0]}, listening on ${where}`,
      `is bound to ${describeSockets(onPort)}, not to ${accepts}; this command connects to ${endpoint.address} (IPv${endpoint.family})`,
      `Point this command at an address that process listens on, or bind Harper's ${endpoint.label} listener to ${endpoint.address}, then re-run it.`);
  }
  return pids[0];
}

/** Read both ports once and name each one's sole accepting listener. */
function observeOwners(http: LoopbackEndpoint, ops: LoopbackEndpoint, io: Partial<AbsoluteToolIo>): { http: number; ops: number } | ListenerRefusal {
  const read = readTcpListenerSockets([http.port, ops.port], io);
  if (read.kind === "unavailable") return refusal("the OS listener table", `cannot be read: ${read.reason}`, read.remedy);
  // The platform the read above used: the same merge readTcpListenerSockets makes.
  const { platform } = { ...ABSOLUTE_TOOL_IO, ...io };
  const httpPid = soleAcceptingListener(read.sockets, http, platform);
  if (typeof httpPid !== "number") return httpPid;
  const opsPid = soleAcceptingListener(read.sockets, ops, platform);
  if (typeof opsPid !== "number") return opsPid;
  return { http: httpPid, ops: opsPid };
}

function readBirth(pid: number, io: Partial<AbsoluteToolIo>): string | ListenerRefusal {
  const birth = readProcessBirthAbsolute(pid, io);
  if (birth.kind === "unavailable") return refusal(`process ${pid}`, `has no readable start time: ${birth.reason}`, birth.remedy);
  return birth.id;
}

/** A refusal when `pid`'s command line cannot be read or is not a recognized Harper one, else null. */
function notHarper(pid: number, endpoint: LoopbackEndpoint, io: Partial<AbsoluteToolIo>): ListenerRefusal | null {
  const where = `${endpoint.label} port ${endpoint.port}`;
  const commandLine = readProcessCommandLineAbsolute(pid, io);
  if (commandLine === null) return refusal(`process ${pid}, listening on ${where}`, "has a command line this CLI cannot read", LISTENER_VISIBILITY_REMEDY);
  if (isHarperProcessCommandLine(commandLine)) return null;
  return refusal(`process ${pid} (${programName(commandLine)}), listening on ${where}`,
    "does not have a recognized Harper command line, as when a port forwarder (docker-proxy, ssh -L) holds that port",
    LISTENER_VISIBILITY_REMEDY);
}

/** The full check (see the module comment). Nothing is sent to either endpoint. */
export function proveInstanceListeners(
  http: LoopbackEndpoint,
  ops: LoopbackEndpoint,
  io: Partial<AbsoluteToolIo> = {},
): ListenerProof {
  const first = observeOwners(http, ops, io);
  if ("kind" in first) return first;
  if (first.http !== first.ops) {
    const forwarder = notHarper(first.ops, ops, io) ?? notHarper(first.http, http, io);
    if (forwarder !== null) return forwarder;
    return refusal(`HTTP port ${http.port} (process ${first.http}) and ops port ${ops.port} (process ${first.ops})`,
      "are held by different processes, so they are not one running instance",
      "Point this command's HTTP and ops endpoints at the same instance, then re-run it.");
  }
  const birth = readBirth(first.http, io);
  if (typeof birth !== "string") return birth;
  const forwarder = notHarper(first.http, ops, io);
  if (forwarder !== null) return forwarder;

  const second = observeOwners(http, ops, io);
  if ("kind" in second) return second;
  const changed = changedListener(http, ops, first.http, birth, second, io);
  if (changed !== null) return changed;
  return { kind: "proven", pid: first.http, birth, http, ops };
}

/**
 * The per-send check against a proof: one listener-table read for both ports
 * and one birth read. Null when nothing changed, else a refusal.
 */
export function recheckInstanceListeners(
  proof: Extract<ListenerProof, { kind: "proven" }>,
  io: Partial<AbsoluteToolIo> = {},
): ListenerRefusal | null {
  const now = observeOwners(proof.http, proof.ops, io);
  if ("kind" in now) return now;
  return changedListener(proof.http, proof.ops, proof.pid, proof.birth, now, io);
}

/** A refusal when either port is now held by another pid, or the proven pid's birth changed; else null. */
function changedListener(
  http: LoopbackEndpoint,
  ops: LoopbackEndpoint,
  pid: number,
  birth: string,
  now: { http: number; ops: number },
  io: Partial<AbsoluteToolIo>,
): ListenerRefusal | null {
  for (const [endpoint, owner] of [[http, now.http], [ops, now.ops]] as const) {
    if (owner !== pid) {
      return refusal(`${endpoint.label} port ${endpoint.port}`,
        `is now held by process ${owner}, not process ${pid}, which this command checked`, RESTARTING_REMEDY);
    }
  }
  const nowBirth = readBirth(pid, io);
  if (typeof nowBirth !== "string") return nowBirth;
  if (nowBirth !== birth) {
    return refusal(`the process listening on HTTP port ${http.port} and ops port ${ops.port}`,
      `changed since this command checked it (${birth}, now ${nowBirth})`, RESTARTING_REMEDY);
  }
  return null;
}

/** A diagnostic program label derived from the first NUL-separated field, or the first whitespace-delimited token. */
function programName(commandLine: string): string {
  const first = commandLine.includes("\u0000") ? commandLine.split("\u0000")[0] : commandLine.trim().split(/\s+/)[0];
  return first.split("/").pop() || "unknown program";
}
