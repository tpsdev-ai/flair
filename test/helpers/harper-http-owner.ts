import { execFileSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";

/** The listener-owner tool for a platform, and the package that provides it. */
export interface SocketOwnerToolRequirement {
  tool: "ss" | "lsof";
  package: "iproute2" | "lsof";
}

export function socketOwnerTool(platform = process.platform): SocketOwnerToolRequirement | undefined {
  if (platform === "linux") return { tool: "ss", package: "iproute2" };
  if (platform === "darwin") return { tool: "lsof", package: "lsof" };
  return undefined;
}

function toolOnPath(file: string): boolean {
  const path = process.env.PATH;
  if (!path) return false;
  return path.split(delimiter).some(dir => {
    if (!dir) return false;
    try { accessSync(join(dir, file), constants.X_OK); return true; } catch { return false; }
  });
}

/**
 * Fail fast when the platform's listener tool is absent, before a real-Harper
 * test spends its readiness budget probing. `onPath` is injectable for tests.
 */
export function assertSocketOwnerTool(
  platform = process.platform,
  onPath: (file: string) => boolean = toolOnPath,
): void {
  const required = socketOwnerTool(platform);
  if (!required || onPath(required.tool)) return;
  throw new Error(
    `Cannot identify the HTTP listener's owner: '${required.tool}' is not on PATH. ` +
    `Install ${required.package} on ${platform} before running real-Harper tests.`,
  );
}

// Bind failures share startHarper's retry with a fresh port pair.
export class PortInUseError extends Error {}

const MAX_DETAIL_LINES = 4;
const MAX_DETAIL_LINE_LENGTH = 200;

export interface SocketOwners {
  pids: number[];
  detail: string;
  available: boolean;
  /** Raw listener lines, at most MAX_DETAIL_LINES of MAX_DETAIL_LINE_LENGTH chars. */
  lines: string[];
  /** Listener lines whose pid could not be parsed. */
  unidentified: number;
}

export interface HttpPortOwnerCheck {
  owned: boolean;
  /** Set when this sample could not identify every listener; the loop retries. */
  unavailableDetail?: string;
}

type Run = (file: string, args: string[]) => string;

function detailLines(output: string): string[] {
  return output.split(/\r?\n/).filter(line => line.trim())
    .slice(0, MAX_DETAIL_LINES).map(line => line.slice(0, MAX_DETAIL_LINE_LENGTH));
}

export function httpSocketOwners(
  port: number,
  platform = process.platform,
  run: Run = (file, args) => execFileSync(file, args, {
    encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "pipe"],
  }),
): SocketOwners {
  const tool = platform === "darwin" ? "lsof" : platform === "linux" ? "ss" : undefined;
  if (!tool) {
    return { pids: [], available: false, detail: `socket owner tool unavailable on ${platform}`, lines: [], unidentified: 0 };
  }
  try {
    const output = run(tool, tool === "lsof"
      ? ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]
      : ["-H", "-ltnp", `sport = :${port}`]);
    const lines = detailLines(output);
    let pids: number[];
    let unidentified: number;
    if (tool === "lsof") {
      const tokens = output.trim().split(/\s+/).filter(Boolean);
      unidentified = tokens.filter(token => !/^\d+$/.test(token)).length;
      pids = tokens.map(Number);
    } else {
      unidentified = output.split(/\r?\n/).filter(line => line.trim() && !/\bpid=\d+/.test(line)).length;
      pids = [...output.matchAll(/\bpid=(\d+)/g)].map(match => Number(match[1]));
    }
    const validPids = pids.filter(pid => Number.isSafeInteger(pid) && pid > 0);
    if (unidentified || validPids.length !== pids.length || (output.trim() && !pids.length)) {
      return {
        pids: [...new Set(validPids)], available: false, lines, unidentified,
        detail: `${tool} could not identify the listening pid: ${lines.join(" | ") || "(no output)"}`,
      };
    }
    return {
      pids: [...new Set(validPids)], available: true, lines, unidentified,
      detail: `${tool}: ${validPids.length ? `listening pid ${[...new Set(validPids)].join(", ")}` : "no listener"}`,
    };
  } catch (err) {
    const error = err as { status?: number; stdout?: string | Buffer; stderr?: string | Buffer; code?: string };
    // lsof exits 1 with no output when there is no matching listener.
    if (tool === "lsof" && error.status === 1 && !String(error.stdout ?? "").trim() && !String(error.stderr ?? "").trim()) {
      return { pids: [], available: true, detail: "lsof: no listener", lines: [], unidentified: 0 };
    }
    return { pids: [], available: false, detail: `${tool} unavailable or failed (${error.code ?? error.status ?? "unknown error"})`, lines: [], unidentified: 0 };
  }
}

export interface PidListeners {
  ports: number[];
  available: boolean;
  detail: string;
}

/**
 * The TCP ports of the listener lines the socket tool attributes to `pid`,
 * read with the same tools as httpSocketOwners but without the per-port filter
 * (Linux `ss -H -ltnp`, macOS `lsof -nP -iTCP -sTCP:LISTEN -Fptn`). It does not
 * show that a port is free: check a port with httpSocketOwners.
 * `available: false` means the tool is absent or failed.
 */
export function tcpListenPortsForPid(
  pid: number,
  platform = process.platform,
  run: Run = (file, args) => execFileSync(file, args, {
    encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "pipe"],
  }),
): PidListeners {
  const tool = platform === "darwin" ? "lsof" : platform === "linux" ? "ss" : undefined;
  if (!tool) return { ports: [], available: false, detail: `socket owner tool unavailable on ${platform}` };
  const command = tool === "lsof" ? "lsof -nP -iTCP -sTCP:LISTEN -Fptn" : "ss -H -ltnp";
  let output: string;
  try {
    output = run(tool, tool === "lsof" ? ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fptn"] : ["-H", "-ltnp"]);
  } catch (err) {
    const error = err as { status?: number; stdout?: string | Buffer; stderr?: string | Buffer; code?: string };
    // lsof exits 1 with no output when no socket matches.
    if (tool === "lsof" && error.status === 1 && !String(error.stdout ?? "").trim() && !String(error.stderr ?? "").trim()) {
      return { ports: [], available: true, detail: "lsof: no listener" };
    }
    return { ports: [], available: false, detail: `\`${command}\` unavailable or failed (${error.code ?? error.status ?? "unknown error"})` };
  }
  const ports = new Set<number>();
  if (tool === "ss") {
    for (const raw of output.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      const fields = line.split(/\s+/);
      if (fields.length < 5) continue;
      const owner = [...line.matchAll(/\bpid=(\d+)/g)].map((match) => Number(match[1]));
      if (!owner.includes(pid)) continue;
      const local = fields[3];
      const colon = local.lastIndexOf(":");
      const port = colon < 0 ? Number.NaN : Number(local.slice(colon + 1));
      if (Number.isInteger(port) && port > 0 && port <= 65535) ports.add(port);
    }
  } else {
    let owner: number | null = null;
    for (const raw of output.split("\n")) {
      const line = raw.trim();
      if (!line) continue;
      if (line[0] === "p") {
        owner = Number(line.slice(1));
        continue;
      }
      if (line[0] !== "n" || owner !== pid) continue;
      const name = line.slice(1);
      const colon = name.lastIndexOf(":");
      const port = colon < 0 ? Number.NaN : Number(name.slice(colon + 1));
      if (Number.isInteger(port) && port > 0 && port <= 65535) ports.add(port);
    }
  }
  const sorted = [...ports].sort((a, b) => a - b);
  return { ports: sorted, available: true, detail: `${tool}: pid ${pid} listens on ${sorted.join(", ") || "no TCP ports"}` };
}

export function checkHttpPortOwner(
  port: number,
  harperPid: number,
  lookup: (port: number) => SocketOwners = httpSocketOwners,
): HttpPortOwnerCheck {
  const owner = lookup(port);
  const foreign = owner.pids.filter(pid => pid !== harperPid);
  if (foreign.length) {
    throw new PortInUseError(`Harper lost HTTP bind on port ${port}: another process holds the port (pid ${foreign.join(", ")}); expected Harper pid ${harperPid}`);
  }
  // Harper's pid plus any other listener line (a foreign pid above, or one
  // whose pid could not be read) is treated as a second listener on the port.
  if (owner.pids.includes(harperPid) && owner.unidentified > 0) {
    throw new PortInUseError(`Harper lost HTTP bind on port ${port}: another listener has no identified pid (${owner.detail}); expected Harper pid ${harperPid}`);
  }
  if (!owner.available) {
    return { owned: false, unavailableDetail: owner.detail };
  }
  return { owned: owner.pids.includes(harperPid) };
}
