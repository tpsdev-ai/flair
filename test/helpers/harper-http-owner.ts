import { execFileSync } from "node:child_process";

// Bind failures share startHarper's retry with a fresh port pair.
export class PortInUseError extends Error {}

export interface SocketOwners {
  pids: number[];
  detail: string;
  available: boolean;
}

type Run = (file: string, args: string[]) => string;

export function httpSocketOwners(
  port: number,
  platform = process.platform,
  run: Run = (file, args) => execFileSync(file, args, {
    encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "pipe"],
  }),
): SocketOwners {
  const tool = platform === "darwin" ? "lsof" : platform === "linux" ? "ss" : undefined;
  if (!tool) return { pids: [], available: false, detail: `socket owner tool unavailable on ${platform}` };
  try {
    const output = run(tool, tool === "lsof"
      ? ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]
      : ["-H", "-ltnp", `sport = :${port}`]);
    const pids = tool === "lsof"
      ? output.trim().split(/\s+/).filter(Boolean).map(Number)
      : [...output.matchAll(/\bpid=(\d+)/g)].map(match => Number(match[1]));
    if ((tool === "ss" && output.split(/\r?\n/).some(line => line.trim() && !/\bpid=\d+/.test(line))) ||
        pids.some(pid => !Number.isSafeInteger(pid) || pid <= 0) || (output.trim() && !pids.length)) {
      return { pids: [], available: false, detail: `${tool} could not identify the listening pid` };
    }
    return { pids: [...new Set(pids)], available: true, detail: `${tool}: ${pids.length ? `listening pid ${pids.join(", ")}` : "no listener"}` };
  } catch (err) {
    const error = err as { status?: number; stdout?: string | Buffer; stderr?: string | Buffer; code?: string };
    // lsof exits 1 with no output when there is no matching listener.
    if (tool === "lsof" && error.status === 1 && !String(error.stdout ?? "").trim() && !String(error.stderr ?? "").trim()) {
      return { pids: [], available: true, detail: "lsof: no listener" };
    }
    return { pids: [], available: false, detail: `${tool} unavailable or failed (${error.code ?? error.status ?? "unknown error"})` };
  }
}

export function checkHttpPortOwner(
  port: number,
  harperPid: number,
  lookup: (port: number) => SocketOwners = httpSocketOwners,
): boolean {
  const owner = lookup(port);
  const foreign = owner.pids.filter(pid => pid !== harperPid);
  if (foreign.length) {
    throw new PortInUseError(`Harper lost HTTP bind on port ${port}: another process holds the port (pid ${foreign.join(", ")}); expected Harper pid ${harperPid}`);
  }
  if (!owner.available) {
    throw new Error(`Cannot verify Harper HTTP bind on port ${port}: ${owner.detail}; expected Harper pid ${harperPid}`);
  }
  return owner.pids.includes(harperPid);
}
