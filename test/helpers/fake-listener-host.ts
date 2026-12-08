/**
 * fake-listener-host.ts — a simulated macOS host for in-process tests of the
 * credential guard (flair#3232): `lsof` and `ps` answer from a table of
 * processes and listening sockets, and every read is recorded, so a test can
 * replace the process on an instance's ports and count the proofs.
 */
import { LSOF_PATH, PS_PATH, type AbsoluteToolIo, type ListenerSocket } from "../../src/lib/listener-table.ts";

export const HARPER = "node /opt/flair/node_modules/harper/dist/bin/harper.js";
export const DOCKER_PROXY = "/usr/bin/docker-proxy -proto tcp -host-ip 127.0.0.1 -host-port 19926";
export const LSTART = "Tue Oct 13 06:46:06 2026";
export const HTTP_PORT = 19926;
export const OPS_PORT = 19925;
export const LOCAL = { baseUrl: `http://127.0.0.1:${HTTP_PORT}`, opsUrl: `http://127.0.0.1:${OPS_PORT}` };

export class FakeHost {
  readonly procs = new Map<number, string>();
  readonly sockets: ListenerSocket[] = [];
  readonly runs: Array<{ file: string; args: string[] }> = [];

  start(pid: number, cmdline: string): this {
    this.procs.set(pid, cmdline);
    return this;
  }

  listen(pid: number, port: number, address: string, family: 4 | 6): this {
    this.sockets.push({ pid, port, address, family });
    return this;
  }

  static harper(address = "127.0.0.1", family: 4 | 6 = 4): FakeHost {
    return new FakeHost().start(4242, HARPER).listen(4242, HTTP_PORT, address, family).listen(4242, OPS_PORT, address, family);
  }

  count(file: string, flag?: string): number {
    return this.runs.filter((r) => r.file === file && (flag === undefined || r.args.includes(flag))).length;
  }

  darwin(): Partial<AbsoluteToolIo> {
    return {
      platform: "darwin",
      run: (file, args) => {
        this.runs.push({ file, args });
        if (file === LSOF_PATH) return this.lsof(args);
        const pid = Number(args[args.indexOf("-p") + 1]);
        const cmdline = this.procs.get(pid);
        if (file !== PS_PATH || cmdline === undefined) throw Object.assign(new Error("exit 1"), { status: 1 });
        return `${args.includes("lstart=") ? LSTART : cmdline}\n`;
      },
      readFile: (path) => { throw new Error(`the macOS readers must not read ${path}`); },
    };
  }

  private lsof(args: string[]): string {
    const ports = args.find((a) => a.startsWith("-iTCP:"))!.slice(6).split(",").map(Number);
    const lines: string[] = [];
    let fd = 10;
    for (const pid of [...new Set(this.sockets.map((s) => s.pid))]) {
      const mine = this.sockets.filter((s) => s.pid === pid && ports.includes(s.port));
      if (mine.length === 0) continue;
      lines.push(`p${pid}`);
      for (const s of mine) {
        const host = s.address === "0.0.0.0" || s.address === "::" ? "*" : s.family === 6 ? `[${s.address}]` : s.address;
        lines.push(`f${fd++}`, `tIPv${s.family}`, `n${host}:${s.port}`);
      }
    }
    if (lines.length === 0) throw Object.assign(new Error("exit 1"), { status: 1, stdout: "" });
    return `${lines.join("\n")}\n`;
  }
}

/** The instance restarts on its ports as `pid`. */
export function replaceInstance(host: FakeHost, pid: number, httpPort = HTTP_PORT, opsPort = OPS_PORT): void {
  host.sockets.splice(0, host.sockets.length);
  host.start(pid, HARPER).listen(pid, httpPort, "127.0.0.1", 4).listen(pid, opsPort, "127.0.0.1", 4);
}
