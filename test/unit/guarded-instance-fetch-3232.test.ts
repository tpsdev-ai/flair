/**
 * guarded-instance-fetch-3232.test.ts — flair#3232 slice 1a: the listener
 * proof that keeps each socket's address and family
 * (src/lib/instance-listener-proof.ts, the address-aware reader in
 * src/lib/listener-table.ts), the intent rule and the guarded fetch seam
 * (src/lib/guarded-instance-fetch.ts).
 *
 * The OS is a fake host with a clock: its lsof and ps answer from a table of
 * processes and sockets (macOS shape) or its /proc does (Linux shape), and every
 * program run is recorded. fetch is a recorder, except in the cases that run
 * real fetch against local servers. Some cases run the real readers: one in a
 * child process against its own ephemeral 127.0.0.1 listeners, one against
 * IPv6-only sockets this process opens.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, createServer, type AddressInfo, type Server } from "node:net";
import { join } from "node:path";
import {
  AMBIENT_SOURCES,
  InstanceGuardRefusal,
  OPERATOR_SUPPLIED_SOURCES,
  createGuardedInstanceFetch,
  decideCredentialDestination,
  type AdminCredentialSource,
} from "../../src/lib/guarded-instance-fetch.js";
import { proveInstanceListeners, recheckInstanceListeners, socketAccepts, type ListenerProof, type LoopbackEndpoint } from "../../src/lib/instance-listener-proof.js";
import { httpBind } from "../../src/lib/http-bind.js";
import {
  LSOF_PATH,
  PS_PATH,
  decodeProcNetAddress,
  lsofListenerSocketArgs,
  parseLsofListenerSockets,
  parseProcNetTcpListenSockets,
  readTcpListenerSockets,
  type AbsoluteToolIo,
  type ListenerSocket,
} from "../../src/lib/listener-table.js";
import { tempDir } from "../helpers/temp-dir.ts";

const HARPER = "node /opt/flair/node_modules/harper/dist/bin/harper.js";
const DOCKER_PROXY = "/usr/bin/docker-proxy -proto tcp -host-ip 127.0.0.1 -host-port 19926 -container-ip 172.17.0.2 -container-port 9926";
const HTTP_PORT = 19926;
const OPS_PORT = 19925;
const REMOTE = { httpUrl: "https://host-a.example", opsUrl: "https://host-a.example:9925" };

// The guard reads these from process.env; every case here runs without them
// unless it sets one itself.
const PROXY_NAMES = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"] as const;
const hostProxyEnv = new Map<string, string | undefined>();
beforeAll(() => {
  for (const name of PROXY_NAMES) {
    hostProxyEnv.set(name, process.env[name]);
    delete process.env[name];
  }
});
afterAll(() => {
  for (const [name, value] of hostProxyEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

// ─── A fake host: processes, sockets and a clock ─────────────────────────────

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `ps -o lstart=` under LC_ALL=C for a start time in epoch seconds. */
function lstart(seconds: number): string {
  const d = new Date(seconds * 1000);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2, " ")} ` +
    `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} ${d.getUTCFullYear()}`;
}

/** An address as it appears in /proc/net/tcp{,6} on a little-endian host. */
function procHex(address: string, family: 4 | 6): string {
  const bytes = family === 4
    ? Buffer.from(address.split(".").map(Number))
    : Buffer.from(expandIpv6(address).map((g) => [g >> 8, g & 0xff]).flat());
  for (let i = 0; i < bytes.length; i += 4) bytes.subarray(i, i + 4).reverse();
  return bytes.toString("hex").toUpperCase();
}

function expandIpv6(address: string): number[] {
  const [head, tail] = address.split("::");
  const parse = (s: string | undefined) => (s ? s.split(":").map((g) => Number.parseInt(g, 16)) : []);
  const h = parse(head);
  const t = tail === undefined ? [] : parse(tail);
  return [...h, ...new Array(8 - h.length - t.length).fill(0), ...t];
}

const TCP_HEADER = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";

class FakeHost {
  /** The clock, in epoch seconds, starting at the real time. */
  now = Math.floor(Date.now() / 1000);
  readonly procs = new Map<number, { cmdline: string; startedAt: number }>();
  sockets: ListenerSocket[] = [];
  readonly runs: Array<{ file: string; args: string[] }> = [];
  readonly reads: string[] = [];
  /** Linux: pids whose /proc/<pid>/fd this user may not read. */
  readonly hiddenFd = new Set<number>();
  /** Called after each program run (`<file> <args>`) or /proc read (`<path>`) has been answered. */
  after: ((event: string) => void) | undefined;

  start(pid: number, cmdline: string): this {
    this.procs.set(pid, { cmdline, startedAt: this.now });
    return this;
  }

  /** The process exits and another starts under the same pid, later. */
  replace(pid: number, cmdline?: string): void {
    this.now += 5;
    const proc = this.procs.get(pid)!;
    this.procs.set(pid, { cmdline: cmdline ?? proc.cmdline, startedAt: this.now });
  }

  listen(pid: number, port: number, address: string, family: 4 | 6): this {
    this.sockets.push({ pid, port, address, family });
    return this;
  }

  /** One Harper process listening on both ports at `address`. */
  static harper(address = "127.0.0.1", family: 4 | 6 = 4, pid = 4242): FakeHost {
    return new FakeHost().start(pid, HARPER).listen(pid, HTTP_PORT, address, family).listen(pid, OPS_PORT, address, family);
  }

  count(file: string, flag?: string): number {
    return this.runs.filter((r) => r.file === file && (flag === undefined || r.args.includes(flag))).length;
  }

  /** macOS: lsof and ps answer from the tables; any other program is absent. */
  darwin(): Partial<AbsoluteToolIo> {
    return {
      platform: "darwin",
      run: (file, args) => {
        this.runs.push({ file, args });
        const out = this.answer(file, args);
        this.after?.(`${file} ${args.join(" ")}`);
        return out;
      },
      readFile: (path) => { throw new Error(`the macOS readers must not read ${path}`); },
    };
  }

  private answer(file: string, args: string[]): string {
    if (file === LSOF_PATH) return this.lsof(args);
    if (file === PS_PATH && args.includes("lstart=")) return this.ps(Number(args[args.indexOf("-p") + 1]), (p) => lstart(p.startedAt));
    if (file === PS_PATH && args.includes("command=")) return this.ps(Number(args[args.indexOf("-p") + 1]), (p) => p.cmdline);
    throw Object.assign(new Error(`spawn ${file} ENOENT`), { code: "ENOENT" });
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

  private ps(pid: number, field: (p: { cmdline: string; startedAt: number }) => string): string {
    const proc = this.procs.get(pid);
    if (!proc) throw Object.assign(new Error("exit 1"), { status: 1 });
    return `${field(proc)}\n`;
  }

  /** Linux: /proc answers from the tables; running any program fails the test. */
  linux(): Partial<AbsoluteToolIo> {
    const inode = (s: ListenerSocket) => String(50_000 + this.sockets.indexOf(s));
    const table = (family: 4 | 6) => [TCP_HEADER, ...this.sockets.filter((s) => s.family === family).map((s, i) =>
      `   ${i}: ${procHex(s.address, family)}:${s.port.toString(16).toUpperCase().padStart(4, "0")} ${"0".repeat(family === 4 ? 8 : 32)}:0000 0A ` +
      `00000000:00000000 00:00000000 00000000  1000        0 ${inode(s)} 1 0000000000000000 100 0 0 10 0`), ""].join("\n");
    const readProc = (path: string): string => {
      if (path === "/proc/net/tcp") return table(4);
      if (path === "/proc/net/tcp6") return table(6);
      const m = /^\/proc\/([0-9]+)\/(stat|cmdline)$/.exec(path);
      const proc = m ? this.procs.get(Number(m[1])) : undefined;
      if (!m || !proc) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      if (m[2] === "cmdline") return `${proc.cmdline.split(" ").join("\u0000")}\u0000`;
      return `${m[1]} (node) S 1 1 1 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 11 0 ${proc.startedAt * 100} 0 0`;
    };
    return {
      platform: "linux",
      endianness: "LE",
      run: (file, args) => {
        this.runs.push({ file, args });
        throw new Error(`the Linux readers must not run ${file}`);
      },
      readFile: (path) => {
        this.reads.push(path);
        const out = readProc(path);
        this.after?.(path);
        return out;
      },
      readDir: (path) => {
        if (path === "/proc") return [...this.procs.keys()].map(String);
        const m = /^\/proc\/([0-9]+)\/fd$/.exec(path);
        if (!m) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
        if (this.hiddenFd.has(Number(m[1]))) throw Object.assign(new Error(`EACCES: ${path}`), { code: "EACCES" });
        return this.sockets.filter((s) => s.pid === Number(m[1])).map((s) => inode(s));
      },
      readLink: (path) => `socket:[${path.split("/").pop()}]`,
    };
  }
}

/** A fetch that records each call and answers 200. */
function recorder() {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const AUTH: RequestInit = { method: "POST", headers: { Authorization: "Basic YWRtaW46eA==" } };
const local = (host = "127.0.0.1") => ({ httpUrl: `http://${host}:${HTTP_PORT}`, opsUrl: `http://${host}:${OPS_PORT}` });

async function refusalOf(send: Promise<Response>): Promise<InstanceGuardRefusal> {
  try {
    await send;
  } catch (err) {
    if (err instanceof InstanceGuardRefusal) return err;
    throw err;
  }
  throw new Error("the guarded fetch sent the request");
}

/** The two loopback endpoints the intent rule derives for `host`. */
function endpoints(host = "127.0.0.1"): { http: LoopbackEndpoint; ops: LoopbackEndpoint } {
  const decision = decideCredentialDestination("--admin-pass", local(host));
  if (decision.kind !== "prove-local") throw new Error(`expected a loopback decision, got ${decision.kind}`);
  return decision;
}

/** A local HTTP server on an ephemeral 127.0.0.1 port that records each request. */
async function recordingServer(handler?: (req: IncomingMessage, res: ServerResponse) => void) {
  const requests: Array<{ url: string; authorization: boolean }> = [];
  const server = createHttpServer((req, res) => {
    requests.push({ url: req.url ?? "", authorization: req.headers.authorization !== undefined });
    if (handler) handler(req, res);
    else res.end("{}");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const close = () => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
  return { port: (server.address() as AddressInfo).port, requests, close };
}

/** How a TCP connect to `host`:`port` ends: "connected" or the error code. */
function connectOutcome(host: string, port: number): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve("timeout");
    }, 5_000);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve("connected");
    });
    socket.once("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve(err.code ?? "error");
    });
  });
}

// ─── The listener table keeps each socket's address and family ───────────────

// Captured from macOS `/usr/sbin/lsof -nP -iTCP:<four ports> -sTCP:LISTEN -Fptn`
// against one process listening on 127.0.0.1, [::1], [::] and 0.0.0.0.
const LSOF_FOUR = "p16102\nf12\ntIPv4\nn127.0.0.1:53531\nf13\ntIPv6\nn[::1]:53532\nf14\ntIPv6\nn*:53533\nf15\ntIPv4\nn*:53534\n";

describe("listener table: sockets with their bound address", () => {
  test("lsof -Fptn output yields each socket's port, pid, address and family", () => {
    expect(parseLsofListenerSockets(LSOF_FOUR)).toEqual([
      { port: 53531, pid: 16102, address: "127.0.0.1", family: 4 },
      { port: 53532, pid: 16102, address: "::1", family: 6 },
      { port: 53533, pid: 16102, address: "::", family: 6 },
      { port: 53534, pid: 16102, address: "0.0.0.0", family: 4 },
    ]);
  });

  test("lsof output with a name and no family, or a pid that is not a number, is unusable", () => {
    expect(parseLsofListenerSockets("p1\nf3\nn127.0.0.1:80\n")).toBeNull();
    expect(parseLsofListenerSockets("px\nf3\ntIPv4\nn127.0.0.1:80\n")).toBeNull();
    expect(parseLsofListenerSockets("p1\nf3\ntIPv6\nn::1:80\n")).toBeNull();
  });

  test("/proc/net/tcp and tcp6 addresses decode to the bound address (little-endian host)", () => {
    expect(decodeProcNetAddress("0100007F", 4, "LE")).toBe("127.0.0.1");
    expect(decodeProcNetAddress("00000000", 4, "LE")).toBe("0.0.0.0");
    expect(decodeProcNetAddress("00000000000000000000000001000000", 6, "LE")).toBe("::1");
    expect(decodeProcNetAddress("00000000000000000000000000000000", 6, "LE")).toBe("::");
    expect(decodeProcNetAddress("0000000000000000FFFF00000100007F", 6, "LE")).toBe("::ffff:7f00:1");
    expect(decodeProcNetAddress("7F000001", 4, "BE")).toBe("127.0.0.1");
    expect(decodeProcNetAddress("0100007", 4, "LE")).toBeNull();
  });

  test("a /proc/net/tcp6 LISTEN row keeps its inode, port and address", () => {
    const table = `${TCP_HEADER}\n   0: 00000000000000000000000001000000:4DBE 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 777 1 0 100 0 0 10 0\n`;
    expect(parseProcNetTcpListenSockets(table, [19902], 6, "LE")).toEqual([{ inode: "777", port: 19902, address: "::1", family: 6 }]);
    expect(parseProcNetTcpListenSockets(table, [19903], 6, "LE")).toEqual([]);
  });

  test("a /proc/net/tcp row whose port field is not exactly four hex digits makes the table unusable", () => {
    const table = (port: string) =>
      `${TCP_HEADER}\n   0: 0100007F:${port} 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 777 1 0 100 0 0 10 0\n`;
    expect(parseProcNetTcpListenSockets(table("4DBE"), [19902], 4, "LE")).toEqual([{ inode: "777", port: 19902, address: "127.0.0.1", family: 4 }]);
    expect(parseProcNetTcpListenSockets(table("4DBEx"), [19902], 4, "LE")).toBeNull();
    expect(parseProcNetTcpListenSockets(table("4DB"), [1243], 4, "LE")).toBeNull();
  });

  test("one lsof run, at its absolute path, reads both ports", () => {
    const host = FakeHost.harper();
    const read = readTcpListenerSockets([HTTP_PORT, OPS_PORT], host.darwin());
    expect(host.runs).toEqual([{ file: LSOF_PATH, args: lsofListenerSocketArgs([HTTP_PORT, OPS_PORT]) }]);
    expect(lsofListenerSocketArgs([HTTP_PORT, OPS_PORT])).toEqual(["-nP", `-iTCP:${HTTP_PORT},${OPS_PORT}`, "-sTCP:LISTEN", "-Fptn"]);
    expect(read.kind === "sockets" && read.sockets.length).toBe(2);
  });

  test("on Linux one pass over /proc reads both ports and names each socket's owner and address", () => {
    const host = FakeHost.harper("::1", 6);
    expect(readTcpListenerSockets([HTTP_PORT, OPS_PORT], host.linux())).toEqual({
      kind: "sockets",
      sockets: [
        { port: HTTP_PORT, pid: 4242, address: "::1", family: 6 },
        { port: OPS_PORT, pid: 4242, address: "::1", family: 6 },
      ],
    });
    expect(host.runs).toEqual([]);
  });
});

// ─── The proof threads the address and family through to the send ───────────

describe("a send connects to exactly the address the proof covered", () => {
  test("a listener bound to another address on the port is refused before any request", async () => {
    const host = new FakeHost().start(4242, HARPER).listen(4242, HTTP_PORT, "127.0.0.2", 4).listen(4242, OPS_PORT, "127.0.0.1", 4);
    const { calls, fetchImpl } = recorder();
    const send = createGuardedInstanceFetch("FLAIR_ADMIN_PASS", local(), { fetchImpl, io: host.darwin() });
    const refusal = await refusalOf(send(`http://127.0.0.1:${HTTP_PORT}/Agent`, AUTH));
    expect(refusal.code).toBe("unproven_local_instance");
    expect(refusal.state).toBe("is bound to 127.0.0.2 (IPv4), not to 127.0.0.1 exactly; this command connects to 127.0.0.1 (IPv4)");
    expect(refusal.state).not.toContain("wildcard");
    expect(calls).toEqual([]);
  });

  test("Linux: the other-address refusal names the IPv4 wildcard as accepted", async () => {
    const host = new FakeHost().start(4242, HARPER).listen(4242, HTTP_PORT, "127.0.0.2", 4).listen(4242, OPS_PORT, "127.0.0.1", 4);
    const { calls, fetchImpl } = recorder();
    const send = createGuardedInstanceFetch("FLAIR_ADMIN_PASS", local(), { fetchImpl, io: host.linux() });
    const refusal = await refusalOf(send(`http://127.0.0.1:${HTTP_PORT}/Agent`, AUTH));
    expect(refusal.state).toBe("is bound to 127.0.0.2 (IPv4), not to 127.0.0.1 or the IPv4 wildcard; this command connects to 127.0.0.1 (IPv4)");
    expect(calls).toEqual([]);
  });

  test("127.0.0.2 is a loopback destination, proven against a listener on 127.0.0.2 and sent to that address", async () => {
    const host = FakeHost.harper("127.0.0.2");
    const { calls, fetchImpl } = recorder();
    const send = createGuardedInstanceFetch("FLAIR_ADMIN_PASS", local("127.0.0.2"), { fetchImpl, io: host.darwin() });
    await send(`http://127.0.0.2:${HTTP_PORT}/Agent`, AUTH);
    expect(calls.map((c) => c.url)).toEqual([`http://127.0.0.2:${HTTP_PORT}/Agent`]);
  });

  test("an IPv4 listener does not accept an IPv6 destination, and an IPv6 loopback listener does not accept IPv4", async () => {
    for (const [listener, family, url] of [
      ["0.0.0.0", 4, "[::1]"],
      ["::1", 6, "127.0.0.1"],
    ] as const) {
      const host = FakeHost.harper(listener, family);
      const { calls, fetchImpl } = recorder();
      const send = createGuardedInstanceFetch("--admin-pass-file", local(url), { fetchImpl, io: host.darwin() });
      const refusal = await refusalOf(send(`http://${url}:${HTTP_PORT}/Agent`, AUTH));
      expect(refusal.code).toBe("unproven_local_instance");
      expect(refusal.state).toContain(family === 4
        ? "is bound to the IPv4 wildcard (0.0.0.0); this command connects to ::1 over IPv6, and the IPv4 wildcard is not accepted for it"
        : "is bound to ::1 (IPv6), not to 127.0.0.1 exactly");
      expect(calls).toEqual([]);
    }
  });

  test("[::1] is a loopback destination, proven against an IPv6 listener and sent to [::1]", async () => {
    const host = FakeHost.harper("::1", 6);
    const { calls, fetchImpl } = recorder();
    const send = createGuardedInstanceFetch("FLAIR_ADMIN_PASS", local("[::1]"), { fetchImpl, io: host.darwin() });
    await send(`http://[::1]:${HTTP_PORT}/Agent`, AUTH);
    expect(calls.map((c) => c.url)).toEqual([`http://[::1]:${HTTP_PORT}/Agent`]);
  });

  test("Linux: localhost is proven against an IPv4 wildcard listener and sent as 127.0.0.1", async () => {
    const host = FakeHost.harper("0.0.0.0", 4);
    const { calls, fetchImpl } = recorder();
    const send = createGuardedInstanceFetch("FLAIR_ADMIN_PASS", local("localhost"), { fetchImpl, io: host.linux() });
    await send(`http://localhost:${HTTP_PORT}/Agent?x=1`, AUTH);
    expect(calls.map((c) => c.url)).toEqual([`http://127.0.0.1:${HTTP_PORT}/Agent?x=1`]);
  });

  test("Linux: an IPv6 wildcard listener counts for [::1], not for 127.0.0.1 or localhost", async () => {
    const { calls, fetchImpl } = recorder();
    const v6 = createGuardedInstanceFetch("FLAIR_ADMIN_PASS", local("[::1]"), { fetchImpl, io: FakeHost.harper("::", 6).linux() });
    await v6(`http://[::1]:${HTTP_PORT}/Agent`, AUTH);
    expect(calls.map((c) => c.url)).toEqual([`http://[::1]:${HTTP_PORT}/Agent`]);
    for (const name of ["127.0.0.1", "localhost"]) {
      for (const platform of ["darwin", "linux"] as const) {
        const host = FakeHost.harper("::", 6);
        const v4 = createGuardedInstanceFetch("FLAIR_ADMIN_PASS", local(name), { fetchImpl, io: platform === "darwin" ? host.darwin() : host.linux() });
        const refusal = await refusalOf(v4(`http://${name}:${HTTP_PORT}/Agent`, AUTH));
        expect(refusal.state).toBe("is bound to the IPv6 wildcard (::); this command connects to 127.0.0.1 over IPv4, and the IPv6 wildcard is not accepted for it");
      }
    }
    expect(calls.length).toBe(1);
  });

  test("macOS: localhost against an IPv4 wildcard listener and [::1] against an IPv6 one are refused before any request", async () => {
    for (const [listener, family, name] of [["0.0.0.0", 4, "localhost"], ["::", 6, "[::1]"]] as const) {
      const { calls, fetchImpl } = recorder();
      const send = createGuardedInstanceFetch("FLAIR_ADMIN_PASS", local(name), { fetchImpl, io: FakeHost.harper(listener, family).darwin() });
      const refusal = await refusalOf(send(`http://${name}:${HTTP_PORT}/Agent`, AUTH));
      expect(refusal.code).toBe("unproven_local_instance");
      expect(refusal.state).toStartWith(`is bound to the IPv${family} wildcard (${listener}); on this platform (darwin) only a listener bound to`);
      expect(calls).toEqual([]);
    }
  });

  test("real IPv6-only sockets on :: do not count for 127.0.0.1; for [::1] they count on Linux only", async () => {
    const listen = () => new Promise<Server>((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen({ host: "::", ipv6Only: true, port: 0 }, () => resolve(server));
    });
    const servers: Server[] = [];
    try {
      servers.push(await listen(), await listen());
      const [httpPort, opsPort] = servers.map((s) => (s.address() as AddressInfo).port);
      // IPv6-only: nothing accepts a connection to 127.0.0.1 on that port.
      expect(await connectOutcome("127.0.0.1", httpPort)).toBe("ECONNREFUSED");
      const ep = (label: "HTTP" | "ops", port: number, address: string, family: 4 | 6): LoopbackEndpoint =>
        ({ label, origin: `http://${family === 6 ? `[${address}]` : address}:${port}`, port, address, family });
      const v4 = proveInstanceListeners(ep("HTTP", httpPort, "127.0.0.1", 4), ep("ops", opsPort, "127.0.0.1", 4));
      expect(v4.kind === "unproven" && v4.state).toBe("is bound to the IPv6 wildcard (::); this command connects to 127.0.0.1 over IPv4, and the IPv6 wildcard is not accepted for it");
      // For [::1], on Linux the same sockets pass the address rule and this test process, not Harper, is refused by
      // the command-line check; on every other platform the address rule refuses the wildcard first.
      const v6 = proveInstanceListeners(ep("HTTP", httpPort, "::1", 6), ep("ops", opsPort, "::1", 6));
      expect(v6.kind === "unproven" && v6.state).toContain(process.platform === "linux"
        ? "does not have a recognized Harper command line"
        : `is bound to the IPv6 wildcard (::); on this platform (${process.platform}) only a listener bound to ::1 exactly is accepted`);
    } finally {
      for (const server of servers) server.close();
    }
  }, 20_000);

  test("a path that starts with // stays on the proven address", async () => {
    const host = FakeHost.harper();
    const { calls, fetchImpl } = recorder();
    const send = createGuardedInstanceFetch("FLAIR_ADMIN_PASS", local(), { fetchImpl, io: host.darwin() });
    await send(`http://127.0.0.1:${HTTP_PORT}//host-b.example/Agent`, AUTH);
    expect(new URL(calls[0].url).host).toBe(`127.0.0.1:${HTTP_PORT}`);
  });
});

// ─── A wildcard listener counts only on Linux ─────────────────────────────────

describe("a wildcard listener counts only on Linux; elsewhere only the endpoint's exact address does", () => {
  test("socketAccepts: the exact address on every platform, the family's wildcard on Linux only, the other family never", () => {
    const v4 = { address: "127.0.0.1", family: 4 } as const;
    const v6 = { address: "::1", family: 6 } as const;
    for (const platform of ["linux", "darwin", "freebsd"] as const) {
      expect(socketAccepts({ address: "127.0.0.1", family: 4 }, v4, platform)).toBe(true);
      expect(socketAccepts({ address: "::1", family: 6 }, v6, platform)).toBe(true);
      expect(socketAccepts({ address: "0.0.0.0", family: 4 }, v4, platform)).toBe(platform === "linux");
      expect(socketAccepts({ address: "::", family: 6 }, v6, platform)).toBe(platform === "linux");
      expect(socketAccepts({ address: "::", family: 6 }, v4, platform)).toBe(false);
      expect(socketAccepts({ address: "0.0.0.0", family: 4 }, v6, platform)).toBe(false);
      expect(socketAccepts({ address: "127.0.0.2", family: 4 }, v4, platform)).toBe(false);
    }
  });

  test("macOS: an IPv6 wildcard listener is refused for [::1], naming the process, the port, the rule and the remedy", () => {
    const { http, ops } = endpoints("[::1]");
    expect(proveInstanceListeners(http, ops, FakeHost.harper("::", 6).darwin())).toEqual({
      kind: "unproven",
      actor: `process 4242, listening on HTTP port ${HTTP_PORT}`,
      state: "is bound to the IPv6 wildcard (::); on this platform (darwin) only a listener bound to ::1 exactly is accepted, and this command connects to ::1 (IPv6)",
      remedy: "Bind Harper's HTTP listener to 127.0.0.1 and point this command at 127.0.0.1, then re-run it.",
    });
  });

  test("macOS and every other non-Linux platform: an IPv4 wildcard listener is refused for 127.0.0.1", () => {
    for (const platform of ["darwin", "freebsd"] as const) {
      const { http, ops } = endpoints();
      const proof = proveInstanceListeners(http, ops, { ...FakeHost.harper("0.0.0.0", 4).darwin(), platform });
      expect(proof).toEqual({
        kind: "unproven",
        actor: `process 4242, listening on HTTP port ${HTTP_PORT}`,
        state: `is bound to the IPv4 wildcard (0.0.0.0); on this platform (${platform}) only a listener bound to 127.0.0.1 exactly is accepted, and this command connects to 127.0.0.1 (IPv4)`,
        remedy: "Bind Harper's HTTP listener to 127.0.0.1 and point this command at 127.0.0.1, then re-run it.",
      });
    }
  });

  test("the other family's wildcard listener is refused on every platform, with the supported 127.0.0.1 HTTP remedy", () => {
    for (const platform of ["linux", "darwin"] as const) {
      for (const [listener, listenerFamily, endpointHost, endpointFamily, address] of [
        ["::", 6, "127.0.0.1", 4, "127.0.0.1"],
        ["0.0.0.0", 4, "[::1]", 6, "::1"],
      ] as const) {
        const { http, ops } = endpoints(endpointHost);
        const proof = proveInstanceListeners(http, ops, FakeHost.harper(listener, listenerFamily)[platform]());
        expect(proof).toEqual({
          kind: "unproven",
          actor: `process 4242, listening on HTTP port ${HTTP_PORT}`,
          state: `is bound to the IPv${listenerFamily} wildcard (${listener}); this command connects to ${address} over IPv${endpointFamily}, and the IPv${listenerFamily} wildcard is not accepted for it`,
          remedy: "Bind Harper's HTTP listener to 127.0.0.1 and point this command at 127.0.0.1, then re-run it.",
        });
      }
    }
  });

  test("the HTTP remedy names an address the real httpBind() accepts, for both refused wildcard families", () => {
    for (const [listener, family, endpointHost] of [["::", 6, "127.0.0.1"], ["0.0.0.0", 4, "[::1]"]] as const) {
      const { http, ops } = endpoints(endpointHost);
      const proof = proveInstanceListeners(http, ops, FakeHost.harper(listener, family).darwin());
      expect(proof.kind).toBe("unproven");
      const remedy = (proof as { remedy: string }).remedy;
      expect(remedy).toBe("Bind Harper's HTTP listener to 127.0.0.1 and point this command at 127.0.0.1, then re-run it.");
      const bound = httpBind("127.0.0.1", HTTP_PORT);
      expect(bound.host).toBe("127.0.0.1");
      expect(bound.bindValue).toBe(`127.0.0.1:${HTTP_PORT}`);
      // An IPv6 loopback endpoint is not one Flair's HTTP bind constructs, so the endpoint-address remedy cannot be applied.
      if (http.family === 6) expect(() => httpBind(http.address, HTTP_PORT)).toThrow();
    }
  });

  test("one pid on two sockets: the same-family wildcard refusal wins over the other-family one, and a mixed ::/::1 listener gets the generic refusal", () => {
    const bothWildcards = new FakeHost().start(4242, HARPER)
      .listen(4242, HTTP_PORT, "0.0.0.0", 4).listen(4242, HTTP_PORT, "::", 6)
      .listen(4242, OPS_PORT, "127.0.0.1", 4);
    const { http, ops } = endpoints();
    expect(proveInstanceListeners(http, ops, bothWildcards.darwin())).toEqual({
      kind: "unproven",
      actor: `process 4242, listening on HTTP port ${HTTP_PORT}`,
      state: `is bound to the IPv4 wildcard (0.0.0.0); on this platform (darwin) only a listener bound to 127.0.0.1 exactly is accepted, and this command connects to 127.0.0.1 (IPv4)`,
      remedy: "Bind Harper's HTTP listener to 127.0.0.1 and point this command at 127.0.0.1, then re-run it.",
    });

    const v6Pair = new FakeHost().start(4242, HARPER)
      .listen(4242, HTTP_PORT, "::", 6).listen(4242, HTTP_PORT, "::1", 6)
      .listen(4242, OPS_PORT, "127.0.0.1", 4);
    expect(proveInstanceListeners(http, ops, v6Pair.darwin())).toEqual({
      kind: "unproven",
      actor: `process 4242, listening on HTTP port ${HTTP_PORT}`,
      state: `is bound to :: (IPv6), ::1 (IPv6), not to 127.0.0.1 exactly; this command connects to 127.0.0.1 (IPv4)`,
      remedy: "Point this command at an address that process listens on, or bind Harper's HTTP listener to 127.0.0.1, then re-run it.",
    });
  });

  test("one pid with two sockets of the other family's wildcard gets the wildcard refusal", () => {
    for (const [wildcard, family, endpointHost, endpointAddress, endpointFamily] of [
      ["::", 6, "127.0.0.1", "127.0.0.1", 4],
      ["0.0.0.0", 4, "[::1]", "::1", 6],
    ] as const) {
      const opsAddress = endpointFamily === 4 ? "127.0.0.1" : "::1";
      const host = new FakeHost().start(4242, HARPER)
        .listen(4242, HTTP_PORT, wildcard, family).listen(4242, HTTP_PORT, wildcard, family)
        .listen(4242, OPS_PORT, opsAddress, endpointFamily);
      const { http, ops } = endpoints(endpointHost);
      expect(proveInstanceListeners(http, ops, host.darwin())).toEqual({
        kind: "unproven",
        actor: `process 4242, listening on HTTP port ${HTTP_PORT}`,
        state: `is bound to the IPv${family} wildcard (${wildcard}); this command connects to ${endpointAddress} over IPv${endpointFamily}, and the IPv${family} wildcard is not accepted for it`,
        remedy: "Bind Harper's HTTP listener to 127.0.0.1 and point this command at 127.0.0.1, then re-run it.",
      });
    }
  });

  test("a listener on the endpoint's address beside the other family's wildcard is accepted, initially and on recheck", () => {
    const ioFor = (host: FakeHost, platform: "linux" | "darwin") => platform === "darwin" ? host.darwin() : host.linux();
    for (const platform of ["linux", "darwin"] as const) {
      const mixed = new FakeHost().start(4242, HARPER)
        .listen(4242, HTTP_PORT, "127.0.0.1", 4).listen(4242, HTTP_PORT, "::", 6)
        .listen(4242, OPS_PORT, "127.0.0.1", 4);
      const { http, ops } = endpoints();
      expect(proveInstanceListeners(http, ops, ioFor(mixed, platform)).kind, `${platform}: 127.0.0.1 and ::`).toBe("proven");

      const established = new FakeHost().start(4242, HARPER)
        .listen(4242, HTTP_PORT, "127.0.0.1", 4).listen(4242, OPS_PORT, "127.0.0.1", 4);
      const proven = proveInstanceListeners(http, ops, ioFor(established, platform));
      expect(proven.kind, `${platform}: 127.0.0.1 alone`).toBe("proven");
      established.listen(4242, HTTP_PORT, "::", 6);
      expect(recheckInstanceListeners(proven as Extract<ListenerProof, { kind: "proven" }>, ioFor(established, platform)),
        `${platform}: recheck after :: is added`).toBeNull();
    }
  });

  test("on Linux, the IPv4 wildcard beside the IPv6 wildcard is accepted for 127.0.0.1", () => {
    const host = new FakeHost().start(4242, HARPER)
      .listen(4242, HTTP_PORT, "0.0.0.0", 4).listen(4242, HTTP_PORT, "::", 6)
      .listen(4242, OPS_PORT, "127.0.0.1", 4);
    const { http, ops } = endpoints();
    expect(proveInstanceListeners(http, ops, host.linux()).kind).toBe("proven");
  });

  test("two processes each holding the other family's wildcard still get the multiple-process refusal, on both platforms", () => {
    for (const platform of ["darwin", "linux"] as const) {
      const host = new FakeHost().start(4242, HARPER).start(5151, HARPER)
        .listen(4242, HTTP_PORT, "::", 6).listen(5151, HTTP_PORT, "::", 6)
        .listen(4242, OPS_PORT, "127.0.0.1", 4);
      const { http, ops } = endpoints();
      const io = platform === "darwin" ? host.darwin() : host.linux();
      expect(proveInstanceListeners(http, ops, io), platform).toEqual({
        kind: "unproven",
        actor: `HTTP port ${HTTP_PORT}`,
        state: "has several listening processes (4242, 5151), so the one serving it cannot be named",
        remedy: `Stop every listener on HTTP port ${HTTP_PORT} but Harper's own, then re-run this command.`,
      });
    }
  });

  test("macOS: a wildcard ops listener beside an exact HTTP listener is refused on the ops port, with the bind-and-restart remedy", () => {
    for (const [httpAddress, opsListener, family, name] of [["127.0.0.1", "0.0.0.0", 4, "127.0.0.1"], ["::1", "::", 6, "[::1]"]] as const) {
      const host = new FakeHost().start(4242, HARPER).listen(4242, HTTP_PORT, httpAddress, family).listen(4242, OPS_PORT, opsListener, family);
      const { http, ops } = endpoints(name);
      const proof = proveInstanceListeners(http, ops, host.darwin());
      expect(proof.kind === "unproven" && proof.actor).toBe(`process 4242, listening on ops port ${OPS_PORT}`);
      expect(proof.kind === "unproven" && proof.state).toStartWith(`is bound to the IPv${family} wildcard (${opsListener}); on this platform (darwin)`);
      expect(proof.kind === "unproven" && proof.remedy).toBe(
        `Bind that instance's ops listener to ${httpAddress} and restart it, then point this command at ${httpAddress}.`);
    }
  });

  test("macOS: listeners bound to the exact ::1 or 127.0.0.1 are proven", () => {
    for (const [address, family, name] of [["::1", 6, "[::1]"], ["127.0.0.1", 4, "127.0.0.1"]] as const) {
      const { http, ops } = endpoints(name);
      const proof = proveInstanceListeners(http, ops, FakeHost.harper(address, family).darwin());
      expect(proof.kind, JSON.stringify(proof)).toBe("proven");
    }
  });

  test("Linux: listeners bound to the family's wildcard are proven for [::1] and 127.0.0.1", () => {
    for (const [address, family, name] of [["::", 6, "[::1]"], ["0.0.0.0", 4, "127.0.0.1"]] as const) {
      const { http, ops } = endpoints(name);
      const proof = proveInstanceListeners(http, ops, FakeHost.harper(address, family).linux());
      expect(proof.kind, JSON.stringify(proof)).toBe("proven");
    }
  });

  test("the rule applies to operator-supplied and ambient credential sources alike", async () => {
    for (const source of [...OPERATOR_SUPPLIED_SOURCES, ...AMBIENT_SOURCES]) {
      const darwin = recorder();
      const refused = createGuardedInstanceFetch(source, local(), { fetchImpl: darwin.fetchImpl, io: FakeHost.harper("0.0.0.0", 4).darwin() });
      expect((await refusalOf(refused(`http://127.0.0.1:${HTTP_PORT}/Agent`, AUTH))).state, source).toStartWith("is bound to the IPv4 wildcard (0.0.0.0)");
      expect(darwin.calls).toEqual([]);
      const linux = recorder();
      const sent = createGuardedInstanceFetch(source, local(), { fetchImpl: linux.fetchImpl, io: FakeHost.harper("0.0.0.0", 4).linux() });
      await sent(`http://127.0.0.1:${HTTP_PORT}/Agent`, AUTH);
      expect(linux.calls.length, source).toBe(1);
    }
  });
});

// ─── lsof and ps by absolute path ─────────────────────────────────────────────

describe("lsof and ps run by absolute path", () => {
  test("every program the proof and its rechecks run is /usr/sbin/lsof or /bin/ps", async () => {
    const host = FakeHost.harper();
    const { fetchImpl } = recorder();
    const send = createGuardedInstanceFetch("FLAIR_ADMIN_PASS", local(), { fetchImpl, io: host.darwin() });
    await send(`http://127.0.0.1:${HTTP_PORT}/Agent`, AUTH);
    await send(`http://127.0.0.1:${OPS_PORT}/`, AUTH);
    expect(host.runs.length).toBeGreaterThan(0);
    expect([...new Set(host.runs.map((r) => r.file))].sort()).toEqual([PS_PATH, LSOF_PATH].sort());
  });

  test("the real readers, in a process whose PATH puts its own lsof and ps first, never run them", () => {
    const dir = tempDir("flair-3232-path-");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const marker = join(dir, "path-tool-ran");
    for (const tool of ["lsof", "ps"]) {
      writeFileSync(join(bin, tool), `#!/bin/sh\necho ${tool} >> "${marker}"\nexit 1\n`, { mode: 0o755 });
    }
    // A Harper-shaped entry path, so the real command-line check passes for this child.
    const entryDir = join(dir, "node_modules", "harper", "dist", "bin");
    mkdirSync(entryDir, { recursive: true });
    const entry = join(entryDir, "harper.js");
    const proofModule = join(import.meta.dir, "..", "..", "src", "lib", "instance-listener-proof.ts");
    writeFileSync(entry, [
      `import { createServer } from "node:net";`,
      `import { proveInstanceListeners } from ${JSON.stringify(proofModule)};`,
      `const listen = () => new Promise((resolve) => { const s = createServer(); s.listen(0, "127.0.0.1", () => resolve(s)); });`,
      `const [h, o] = [await listen(), await listen()];`,
      `const ep = (label, s) => ({ label, origin: "http://127.0.0.1:" + s.address().port, port: s.address().port, address: "127.0.0.1", family: 4 });`,
      `const proof = proveInstanceListeners(ep("HTTP", h), ep("ops", o));`,
      `console.log(JSON.stringify({ pid: process.pid, proof }));`,
      `h.close(); o.close();`,
    ].join("\n"));
    const run = spawnSync(process.execPath, [entry], {
      argv0: "bun",
      env: { PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: dir, FLAIR_TEST_ALLOW_BUN_HARPER: "listener proof readers under a shadowed PATH, flair#3232" },
      encoding: "utf-8",
      timeout: 30_000,
    });
    expect(run.status, run.stderr).toBe(0);
    let ran = "";
    try {
      ran = readFileSync(marker, "utf-8");
    } catch (err: any) {
      if (err?.code !== "ENOENT") throw err;
    }
    expect(ran).toBe("");
    const { pid, proof } = JSON.parse(run.stdout.trim());
    expect(proof.kind, JSON.stringify(proof)).toBe("proven");
    expect(proof.pid).toBe(pid);
  }, 40_000);
});

// ─── Cadence: one full proof per guard, one read per send ─────────────────────

describe("cadence", () => {
  const SENDS = 10;

  test("macOS: one full proof, then each send runs lsof once (both ports) and ps once (birth)", async () => {
    const host = FakeHost.harper();
    const { calls, fetchImpl } = recorder();
    const send = createGuardedInstanceFetch("FLAIR_ADMIN_PASS", local(), { fetchImpl, io: host.darwin() });
    await send(`http://127.0.0.1:${HTTP_PORT}/Agent`, AUTH);
    const afterFirst = host.runs.length;
    for (let i = 1; i < SENDS; i++) await send(`http://127.0.0.1:${HTTP_PORT}/Agent`, AUTH);
    expect(calls.length).toBe(SENDS);
    expect((host.runs.length - afterFirst) / (SENDS - 1)).toBe(2);
    expect(host.count(LSOF_PATH)).toBe(2 + SENDS);
    expect(host.count(PS_PATH, "lstart=")).toBe(2 + SENDS);
    expect(host.count(PS_PATH, "command=")).toBe(1);
  });

  test("Linux: no program runs; one full proof, then one listener-table read per send", async () => {
    const host = FakeHost.harper();
    const { calls, fetchImpl } = recorder();
    const send = createGuardedInstanceFetch("HDB_ADMIN_PASSWORD", local(), { fetchImpl, io: host.linux() });
    for (let i = 0; i < SENDS; i++) await send(`http://127.0.0.1:${OPS_PORT}/`, AUTH);
    expect(calls.length).toBe(SENDS);
    expect(host.runs).toEqual([]);
    expect(host.reads.filter((p) => p === "/proc/net/tcp").length).toBe(2 + SENDS);
    expect(host.reads.filter((p) => p.endsWith("/cmdline")).length).toBe(1);
  });
});

// ─── A listener that changes after the proof ──────────────────────────────────

describe("a listener that changes between the proof and a send", () => {
  test("a new process under the same pid (a later start time) refuses that send and every later one", async () => {
    const host = FakeHost.harper();
    const { calls, fetchImpl } = recorder();
    const send = createGuardedInstanceFetch("FLAIR_ADMIN_PASS", local(), { fetchImpl, io: host.darwin() });
    await send(`http://127.0.0.1:${HTTP_PORT}/Agent`, AUTH);
    host.replace(4242);
    const refusal = await refusalOf(send(`http://127.0.0.1:${HTTP_PORT}/Agent`, AUTH));
    expect(refusal.state).toContain("changed since this command checked it");
    const runs = host.runs.length;
    await refusalOf(send(`http://127.0.0.1:${HTTP_PORT}/Agent`, AUTH));
    expect(host.runs.length).toBe(runs);
    expect(calls.length).toBe(1);
  });

  test("a port taken over by another process refuses the send", async () => {
    const host = FakeHost.harper();
    const { calls, fetchImpl } = recorder();
    const send = createGuardedInstanceFetch("--admin-pass", local(), { fetchImpl, io: host.linux() });
    await send(`http://127.0.0.1:${HTTP_PORT}/Agent`, AUTH);
    host.start(5151, HARPER);
    host.sockets = host.sockets.map((s) => (s.port === OPS_PORT ? { ...s, pid: 5151 } : s));
    const refusal = await refusalOf(send(`http://127.0.0.1:${OPS_PORT}/`, AUTH));
    expect(refusal.state).toBe("is now held by process 5151, not process 4242, which this command checked");
    expect(calls.length).toBe(1);
  });
});

// ─── The initial proof ─────────────────────────────────────────────────────────

describe("the initial proof", () => {
  test("two Harper processes, one on each port, are refused with no request made", async () => {
    const host = new FakeHost().start(4242, HARPER).start(5151, HARPER)
      .listen(4242, HTTP_PORT, "127.0.0.1", 4).listen(5151, OPS_PORT, "127.0.0.1", 4);
    const { calls, fetchImpl } = recorder();
    const send = createGuardedInstanceFetch("FLAIR_ADMIN_PASS", local(), { fetchImpl, io: host.darwin() });
    const refusal = await refusalOf(send(`http://127.0.0.1:${HTTP_PORT}/Agent`, AUTH));
    expect(refusal.actor).toBe(`HTTP port ${HTTP_PORT} (process 4242) and ops port ${OPS_PORT} (process 5151)`);
    expect(refusal.state).toBe("are held by different processes, so they are not one running instance");
    expect(calls).toEqual([]);
  });

  test("Harper on the ops port and another program on the HTTP port: the HTTP listener's command line is refused", async () => {
    const host = new FakeHost().start(4242, HARPER).start(700, DOCKER_PROXY)
      .listen(700, HTTP_PORT, "127.0.0.1", 4).listen(4242, OPS_PORT, "127.0.0.1", 4);
    const { calls, fetchImpl } = recorder();
    const send = createGuardedInstanceFetch("FLAIR_ADMIN_PASS", local(), { fetchImpl, io: host.darwin() });
    const refusal = await refusalOf(send(`http://127.0.0.1:${HTTP_PORT}/Agent`, AUTH));
    expect(refusal.actor).toBe(`process 700 (docker-proxy), listening on HTTP port ${HTTP_PORT}`);
    expect(refusal.state).toContain("does not have a recognized Harper command line");
    expect(calls).toEqual([]);
  });

  test("two processes listening on one port are refused with no request made", async () => {
    for (const platform of ["darwin", "linux"] as const) {
      const host = FakeHost.harper("0.0.0.0").start(5151, "/usr/bin/nc -l 127.0.0.1 19926").listen(5151, HTTP_PORT, "127.0.0.1", 4);
      const { calls, fetchImpl } = recorder();
      const io = platform === "darwin" ? host.darwin() : host.linux();
      const send = createGuardedInstanceFetch("FLAIR_ADMIN_PASS", local(), { fetchImpl, io });
      const refusal = await refusalOf(send(`http://127.0.0.1:${HTTP_PORT}/Agent`, AUTH));
      expect(refusal.state).toBe("has several listening processes (4242, 5151), so the one serving it cannot be named");
      expect(calls).toEqual([]);
    }
  });

  test("a process that replaces the owner under the same pid after its command line is read is refused", () => {
    for (const platform of ["darwin", "linux"] as const) {
      const host = FakeHost.harper();
      host.after = (event) => {
        if (!event.endsWith("command=") && !event.endsWith("/cmdline")) return;
        host.after = undefined;
        host.replace(4242, "/usr/bin/nc -l 127.0.0.1 19926");
      };
      const { http, ops } = endpoints();
      const proof = proveInstanceListeners(http, ops, platform === "darwin" ? host.darwin() : host.linux());
      expect(proof.kind === "unproven" && proof.state).toStartWith("changed since this command checked it");
    }
  });

  test("a port taken by another process between the proof's two listener reads is refused", () => {
    const host = FakeHost.harper();
    host.after = (event) => {
      if (!event.endsWith("command=")) return;
      host.after = undefined;
      host.start(5151, HARPER);
      host.sockets = host.sockets.map((s) => (s.port === OPS_PORT ? { ...s, pid: 5151 } : s));
    };
    const { http, ops } = endpoints();
    const proof = proveInstanceListeners(http, ops, host.darwin());
    expect(proof.kind === "unproven" && proof.state).toBe("is now held by process 5151, not process 4242, which this command checked");
  });
});

describe("Linux: a listening socket whose owner cannot be inspected", () => {
  const withHiddenListener = () => {
    const host = new FakeHost().start(6000, "/usr/bin/nc -l 127.0.0.1 19926").listen(6000, HTTP_PORT, "127.0.0.1", 4);
    host.hiddenFd.add(6000);
    return host;
  };

  test("makes the listener table unavailable, alone or beside an inspectable Harper listener", () => {
    const alone = withHiddenListener();
    const beside = withHiddenListener().start(4242, HARPER).listen(4242, HTTP_PORT, "0.0.0.0", 4).listen(4242, OPS_PORT, "0.0.0.0", 4);
    for (const host of [alone, beside]) {
      const read = readTcpListenerSockets([HTTP_PORT, OPS_PORT], host.linux());
      expect(read.kind === "unavailable" && read.reason).toContain("whose owner could not be found or inspected");
    }
  });

  test("refuses the send with no request made", async () => {
    const host = withHiddenListener().start(4242, HARPER).listen(4242, HTTP_PORT, "0.0.0.0", 4).listen(4242, OPS_PORT, "0.0.0.0", 4);
    const { calls, fetchImpl } = recorder();
    const send = createGuardedInstanceFetch("FLAIR_ADMIN_PASS", local(), { fetchImpl, io: host.linux() });
    const refusal = await refusalOf(send(`http://127.0.0.1:${HTTP_PORT}/Agent`, AUTH));
    expect(refusal.actor).toBe("the OS listener table");
    expect(calls).toEqual([]);
  });
});

// ─── The intent rule: each credential source against each destination class ──

type Outcome = "sent" | "refused";

const CLASSES: Array<{ name: string; destination: { httpUrl: string; opsUrl: string }; host: () => FakeHost; operator: Outcome; ambient: Outcome }> = [
  { name: "loopback, one Harper process", destination: local(), host: () => FakeHost.harper(), operator: "sent", ambient: "sent" },
  {
    name: "non-loopback http",
    destination: { httpUrl: "http://host-a.example:9926", opsUrl: "http://host-a.example:9925" },
    host: () => new FakeHost(), operator: "refused", ambient: "refused",
  },
  {
    name: "non-loopback https, ops on the same host",
    destination: { httpUrl: "https://host-a.example", opsUrl: "https://host-a.example:9925" },
    host: () => new FakeHost(), operator: "sent", ambient: "refused",
  },
  {
    name: "non-loopback https, ops on another host",
    destination: { httpUrl: "https://host-a.example", opsUrl: "https://host-b.example:9925" },
    host: () => new FakeHost(), operator: "refused", ambient: "refused",
  },
  {
    name: "loopback port published by docker-proxy",
    destination: local(),
    host: () => new FakeHost().start(700, DOCKER_PROXY).listen(700, HTTP_PORT, "127.0.0.1", 4).listen(700, OPS_PORT, "127.0.0.1", 4),
    operator: "refused", ambient: "refused",
  },
];

const SOURCES: AdminCredentialSource[] = [...OPERATOR_SUPPLIED_SOURCES, ...AMBIENT_SOURCES];

describe("intent rule: credential source x destination", () => {
  for (const cls of CLASSES) {
    for (const source of SOURCES) {
      const operator = (OPERATOR_SUPPLIED_SOURCES as readonly string[]).includes(source);
      const expected = operator ? cls.operator : cls.ambient;
      test(`${source} to ${cls.name}: ${expected}`, async () => {
        const host = cls.host();
        const { calls, fetchImpl } = recorder();
        const send = createGuardedInstanceFetch(source, cls.destination, { fetchImpl, io: host.darwin() });
        const target = `${cls.destination.httpUrl}/Agent`;
        if (expected === "sent") {
          await send(target, AUTH);
          expect(calls.length).toBe(1);
          expect((calls[0].init.headers as Record<string, string>).Authorization).toBe("Basic YWRtaW46eA==");
          return;
        }
        const refusal = await refusalOf(send(target, AUTH));
        expect(calls).toEqual([]);
        for (const part of [refusal.actor, refusal.state, refusal.remedy]) {
          expect(part.length).toBeGreaterThan(0);
          expect(refusal.message).toContain(part);
        }
        if (!operator && cls.name.startsWith("non-loopback")) {
          expect(refusal.remedy).toBe("Give this command the remote instance's admin password with --admin-pass-file <path>.");
        }
      });
    }
  }

  test("the rule itself: loopback needs the proof, operator-supplied https is remote, ambient non-loopback is refused", () => {
    expect(decideCredentialDestination("--admin-pass", local()).kind).toBe("prove-local");
    expect(decideCredentialDestination("--admin-pass-file", { httpUrl: "https://host-a.example", opsUrl: "https://host-a.example:9925" }))
      .toEqual({ kind: "remote", httpOrigin: "https://host-a.example", opsOrigin: "https://host-a.example:9925" });
    const ambient = decideCredentialDestination("~/.flair/admin-pass", { httpUrl: "https://host-a.example", opsUrl: "https://host-a.example:9925" });
    expect(ambient.kind === "refused" && ambient.actor).toBe("the admin credential from ~/.flair/admin-pass");
  });

  test("a source outside the two command-line flags counts as ambient", () => {
    const decision = decideCredentialDestination("--ops-target" as AdminCredentialSource, { httpUrl: "https://host-a.example", opsUrl: "https://host-a.example:9925" });
    expect(decision.kind).toBe("refused");
  });

  test("a loopback endpoint over https, two endpoints on one port, and a URL with a user name are refused", () => {
    expect(decideCredentialDestination("--admin-pass", { httpUrl: "https://127.0.0.1:9926", opsUrl: "http://127.0.0.1:9925" }).kind).toBe("refused");
    expect(decideCredentialDestination("--admin-pass", { httpUrl: "http://127.0.0.1:9926", opsUrl: "http://127.0.0.1:9926" }).kind).toBe("refused");
    const withUser = decideCredentialDestination("--admin-pass", { httpUrl: "https://user-a:pw@host-a.example", opsUrl: "https://host-a.example:9925" });
    expect(withUser.kind === "refused" && withUser.state).toBe("carries a user name or password in its URL");
    expect(JSON.stringify(withUser)).not.toContain("pw");
  });

  test("an ops endpoint with the wrong scheme is refused before any request: remote http ops, loopback https ops", async () => {
    for (const destination of [
      { httpUrl: "https://host-a.example", opsUrl: "http://host-a.example:9925" },
      { httpUrl: `http://127.0.0.1:${HTTP_PORT}`, opsUrl: `https://127.0.0.1:${OPS_PORT}` },
    ]) {
      const decision = decideCredentialDestination("--admin-pass", destination);
      expect(decision.kind === "refused" && decision.actor).toBe(`the ops endpoint ${new URL(destination.opsUrl).origin}`);
      const host = FakeHost.harper();
      const { calls, fetchImpl } = recorder();
      const send = createGuardedInstanceFetch("--admin-pass", destination, { fetchImpl, io: host.darwin() });
      await refusalOf(send(`${destination.httpUrl}/Agent`, AUTH));
      expect(calls).toEqual([]);
      expect(host.runs).toEqual([]);
    }
  });

  test("an IPv4-mapped IPv6 host is refused for either credential class, naming its IPv4 form", async () => {
    for (const source of ["--admin-pass-file", "FLAIR_ADMIN_PASS"] as const) {
      for (const [scheme, mapped, plain] of [
        ["https", "[::ffff:127.0.0.1]", "127.0.0.1"],
        ["http", "[::ffff:127.0.0.1]", "127.0.0.1"],
        ["https", "[::ffff:10.0.0.1]", "10.0.0.1"],
      ]) {
        const destination = { httpUrl: `${scheme}://${mapped}:${HTTP_PORT}`, opsUrl: `${scheme}://${mapped}:${OPS_PORT}` };
        const decision = decideCredentialDestination(source, destination);
        expect(decision.kind === "refused" && decision.state).toBe("names an IPv4-mapped IPv6 address");
        expect(decision.kind === "refused" && decision.remedy).toBe(`Write the HTTP endpoint's host as ${plain}.`);
        const { calls, fetchImpl } = recorder();
        await refusalOf(createGuardedInstanceFetch(source, destination, { fetchImpl })(`${destination.httpUrl}/Agent`, AUTH));
        expect(calls).toEqual([]);
      }
    }
  });
});

// ─── The seam itself ──────────────────────────────────────────────────────────

describe("guarded fetch", () => {
  test("no send follows a redirect: error unless the caller asked for manual, which hands the 3xx back unfollowed", async () => {
    const host = FakeHost.harper();
    const { calls, fetchImpl } = recorder();
    const send = createGuardedInstanceFetch("FLAIR_ADMIN_PASS", local(), { fetchImpl, io: host.darwin() });
    await send(`http://127.0.0.1:${HTTP_PORT}/Agent`, { ...AUTH, redirect: "follow" });
    await send(`http://127.0.0.1:${HTTP_PORT}/Agent`, { ...AUTH });
    const remote = createGuardedInstanceFetch("--admin-pass", { httpUrl: "https://host-a.example", opsUrl: "https://host-a.example:9925" }, { fetchImpl });
    await remote("https://host-a.example/Agent", { ...AUTH, redirect: "manual" });
    expect(calls.map((c) => c.init.redirect)).toEqual(["error", "error", "manual"]);
  });

  test("a request to an origin other than the guard's two endpoints is refused", async () => {
    const { calls, fetchImpl } = recorder();
    const remote = createGuardedInstanceFetch("--admin-pass", { httpUrl: "https://host-a.example", opsUrl: "https://host-a.example:9925" }, { fetchImpl });
    const refusal = await refusalOf(remote("https://host-b.example/Agent", AUTH));
    expect(refusal.actor).toBe("this request's destination https://host-b.example");
    const host = FakeHost.harper();
    const loopback = createGuardedInstanceFetch("FLAIR_ADMIN_PASS", local(), { fetchImpl, io: host.darwin() });
    await refusalOf(loopback("http://127.0.0.1:9999/Agent", AUTH));
    expect(host.runs).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("a request input that is not an absolute URL is refused without echoing it", async () => {
    const host = FakeHost.harper();
    const { calls, fetchImpl } = recorder();
    for (const send of [
      createGuardedInstanceFetch("FLAIR_ADMIN_PASS", local(), { fetchImpl, io: host.darwin() }),
      createGuardedInstanceFetch("--admin-pass", REMOTE, { fetchImpl }),
    ]) {
      const refusal = await refusalOf(send("/Agent?marker-a", AUTH));
      expect(refusal.state).toBe("is not an absolute URL");
      expect(refusal.message).not.toContain("marker-a");
    }
    expect(calls).toEqual([]);
    expect(host.runs).toEqual([]);
  });

  test("a request URL that is not http or https is refused, even when its origin is an endpoint's", async () => {
    const { calls, fetchImpl } = recorder();
    const remote = createGuardedInstanceFetch("--admin-pass", REMOTE, { fetchImpl });
    expect((await refusalOf(remote("blob:https://host-a.example/id-a", AUTH))).state).toBe("uses blob:, not http or https");
    expect((await refusalOf(remote("http://host-a.example/Agent", AUTH))).actor).toBe("this request's destination http://host-a.example");
    const loopback = createGuardedInstanceFetch("FLAIR_ADMIN_PASS", local(), { fetchImpl, io: FakeHost.harper().darwin() });
    await refusalOf(loopback(`blob:http://127.0.0.1:${HTTP_PORT}/id-a`, AUTH));
    await refusalOf(loopback(`https://127.0.0.1:${HTTP_PORT}/Agent`, AUTH));
    expect(calls).toEqual([]);
  });

  test("a request URL carrying a user name or password is refused without repeating the password", async () => {
    const { calls, fetchImpl } = recorder();
    const remote = createGuardedInstanceFetch("--admin-pass", REMOTE, { fetchImpl });
    const refusal = await refusalOf(remote("https://user-a:pw-a@host-a.example/Agent", AUTH));
    expect(refusal.state).toBe("carries a user name or password");
    expect(refusal.message).not.toContain("pw-a");
    expect(calls).toEqual([]);
  });

  test("real fetch: a 302 from the instance fails the send, and the redirect target receives no request", async () => {
    const target = await recordingServer();
    const redirecting = await recordingServer((_req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${target.port}/landing` });
      res.end();
    });
    try {
      const host = new FakeHost().start(4242, HARPER).listen(4242, redirecting.port, "127.0.0.1", 4).listen(4242, OPS_PORT, "127.0.0.1", 4);
      const send = createGuardedInstanceFetch("FLAIR_ADMIN_PASS",
        { httpUrl: `http://127.0.0.1:${redirecting.port}`, opsUrl: `http://127.0.0.1:${OPS_PORT}` }, { io: host.darwin(), env: {} });
      let outcome: unknown = "resolved";
      try {
        await send(`http://127.0.0.1:${redirecting.port}/Agent`, { ...AUTH, redirect: "follow" });
      } catch (err) {
        outcome = err;
      }
      expect(outcome).not.toBe("resolved");
      expect(outcome).not.toBeInstanceOf(InstanceGuardRefusal);
      expect(redirecting.requests).toEqual([{ url: "/Agent", authorization: true }]);
      expect(target.requests).toEqual([]);
    } finally {
      await Promise.all([target.close(), redirecting.close()]);
    }
  }, 20_000);

  test("a refused proof refuses every later send without reading the OS again", async () => {
    const host = new FakeHost();
    const { calls, fetchImpl } = recorder();
    const send = createGuardedInstanceFetch("FLAIR_ADMIN_PASS", local(), { fetchImpl, io: host.darwin() });
    const first = await refusalOf(send(`http://127.0.0.1:${HTTP_PORT}/Agent`, AUTH));
    expect(first.actor).toBe(`HTTP port ${HTTP_PORT}`);
    expect(first.state).toBe("has no listening process this CLI can see");
    expect(first.message).toBe(
      `unproven_local_instance: refusing to send the admin credential to http://127.0.0.1:${HTTP_PORT}: ${first.actor} ${first.state}. ${first.remedy}`,
    );
    const runs = host.runs.length;
    await refusalOf(send(`http://127.0.0.1:${HTTP_PORT}/Agent`, AUTH));
    expect(host.runs.length).toBe(runs);
    expect(calls).toEqual([]);
  });
});

// ─── Proxy variables ──────────────────────────────────────────────────────────

describe("proxy variables", () => {
  test("each proxy variable, in either case, refuses a loopback send, naming the variable and not its value", async () => {
    for (const name of PROXY_NAMES) {
      const host = FakeHost.harper();
      const { calls, fetchImpl } = recorder();
      const send = createGuardedInstanceFetch("FLAIR_ADMIN_PASS", local(), { fetchImpl, io: host.darwin(), env: { [name]: "http://proxy-a.example:3128" } });
      const refusal = await refusalOf(send(`http://127.0.0.1:${HTTP_PORT}/Agent`, AUTH));
      expect(refusal.actor).toBe("this command's environment");
      expect(refusal.state).toBe(`sets ${name}, so fetch may send the request through a proxy`);
      expect(refusal.remedy).toBe(`Unset ${name} for this command, then re-run it.`);
      expect(refusal.message).not.toContain("proxy-a.example");
      expect(calls).toEqual([]);
      expect(host.runs).toEqual([]);
    }
  });

  test("a proxy variable refuses a loopback send that NO_PROXY names", async () => {
    for (const exclusion of ["NO_PROXY", "no_proxy"]) {
      const { calls, fetchImpl } = recorder();
      const env = { HTTP_PROXY: "http://proxy-a.example:3128", [exclusion]: "127.0.0.1,localhost" };
      const send = createGuardedInstanceFetch("FLAIR_ADMIN_PASS", local(), { fetchImpl, io: FakeHost.harper().darwin(), env });
      const refusal = await refusalOf(send(`http://127.0.0.1:${HTTP_PORT}/Agent`, AUTH));
      expect(refusal.state).toBe("sets HTTP_PROXY, so fetch may send the request through a proxy");
      expect(calls).toEqual([]);
    }
  });

  test("an empty proxy variable does not refuse a loopback send", async () => {
    for (const name of PROXY_NAMES) {
      const { calls, fetchImpl } = recorder();
      const send = createGuardedInstanceFetch("FLAIR_ADMIN_PASS", local(), { fetchImpl, io: FakeHost.harper().darwin(), env: { [name]: "" } });
      await send(`http://127.0.0.1:${HTTP_PORT}/Agent`, AUTH);
      expect(calls).toHaveLength(1);
    }
  });

  test("a remote https send with an operator-supplied credential is not refused for a proxy variable", async () => {
    const env = Object.fromEntries(PROXY_NAMES.map((name) => [name, "http://proxy-a.example:3128"]));
    const { calls, fetchImpl } = recorder();
    const send = createGuardedInstanceFetch("--admin-pass", REMOTE, { fetchImpl, env });
    await send("https://host-a.example/Agent", AUTH);
    expect(calls.map((c) => c.url)).toEqual(["https://host-a.example/Agent"]);
  });

  test("real fetch with HTTP_PROXY set in process.env: the send is refused, and neither the proxy nor the instance receives a request", async () => {
    const proxy = await recordingServer();
    const target = await recordingServer();
    process.env.HTTP_PROXY = `http://127.0.0.1:${proxy.port}`;
    try {
      const host = new FakeHost().start(4242, HARPER).listen(4242, target.port, "127.0.0.1", 4).listen(4242, OPS_PORT, "127.0.0.1", 4);
      const send = createGuardedInstanceFetch("FLAIR_ADMIN_PASS",
        { httpUrl: `http://127.0.0.1:${target.port}`, opsUrl: `http://127.0.0.1:${OPS_PORT}` }, { io: host.darwin() });
      const refusal = await refusalOf(send(`http://127.0.0.1:${target.port}/Agent`, AUTH));
      expect(refusal.remedy).toBe("Unset HTTP_PROXY for this command, then re-run it.");
    } finally {
      delete process.env.HTTP_PROXY;
      await Promise.all([proxy.close(), target.close()]);
    }
    expect(proxy.requests).toEqual([]);
    expect(target.requests).toEqual([]);
  }, 20_000);
});
