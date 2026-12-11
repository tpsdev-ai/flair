import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decideHttpListenerOwner,
  formatHolderCommand,
  formatHttpListenerHolder,
  formatHttpListenerOwnerMessage,
  probeHttpEndpoint,
  type HttpListenerEndpoint,
  type HttpListenerOwnerIo,
  type ListenerProbe,
} from "../../src/lib/http-listener-owner.ts";
import { ABSOLUTE_TOOL_IO, LSOF_PATH, type AbsoluteToolIo } from "../../src/lib/listener-table.ts";

const PORT = 19926;
const ENDPOINT: HttpListenerEndpoint = { port: PORT };
const OWN = 1111;
const FOREIGN = 2222;

function procRow(pid: number, inode: string): string {
  return `  0: 0100007F:${PORT.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 ${inode} 1 0 1 0 0`;
}

/** Linux io: LISTEN rows on PORT, one socket inode per pid. */
function linuxIo(pids: number[], opts: { extraInode?: string } = {}): HttpListenerOwnerIo {
  const inodes = new Map(pids.map((pid, index) => [pid, String(100 + index)]));
  const rows = pids.map((pid) => procRow(pid, inodes.get(pid)!));
  if (opts.extraInode) rows.push(procRow(9999, opts.extraInode));
  const table = ["  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode", ...rows].join("\n");
  const io: Partial<AbsoluteToolIo> = {
    platform: "linux",
    readFile(path: string): string {
      if (path === "/proc/net/tcp") return table;
      if (path === "/proc/net/tcp6") return "  sl  local_address rem_address   st";
      throw Object.assign(new Error("no such file"), { code: "ENOENT" });
    },
    readDir(path: string): string[] {
      if (path === "/proc") return ["1", ...pids.map(String)];
      const match = /^\/proc\/([0-9]+)\/fd$/.exec(path);
      if (match && inodes.has(Number(match[1]))) return ["3"];
      throw Object.assign(new Error("no fd"), { code: "ENOENT" });
    },
    readLink(path: string): string {
      const match = /^\/proc\/([0-9]+)\/fd\/3$/.exec(path);
      if (match && inodes.has(Number(match[1]))) return `socket:[${inodes.get(Number(match[1]))}]`;
      throw Object.assign(new Error("no link"), { code: "ENOENT" });
    },
  };
  return io;
}

/** Non-Linux io: lsof -Fptn output, one socket per pid. */
function lsofIo(pids: number[], output?: string): HttpListenerOwnerIo {
  const text = output ?? pids.map((pid) => `p${pid}\ntIPv4\nn127.0.0.1:${PORT}\n`).join("");
  return {
    platform: "darwin",
    run(file: string): string {
      if (file !== LSOF_PATH) throw Object.assign(new Error("not found"), { code: "ENOENT" });
      return text;
    },
  };
}

function lsofEmpty(): HttpListenerOwnerIo {
  return {
    platform: "darwin",
    run(): string {
      throw Object.assign(new Error("no matches"), { status: 1, stdout: "" });
    },
  };
}

/** Non-Linux io: lsof exits 1 with a message on stderr, as a failed lsof does. */
function lsofFailing(): HttpListenerOwnerIo {
  return {
    platform: "darwin",
    run(): string {
      throw Object.assign(new Error("exit 1"), { status: 1, stdout: "", stderr: "lsof: unknown service x for tcp\n" });
    },
  };
}

function lsofToolError(): HttpListenerOwnerIo {
  return {
    platform: "darwin",
    run(): string {
      throw Object.assign(new Error("lsof missing"), { code: "ENOENT" });
    },
  };
}

const refusingConnect = async (): Promise<ListenerProbe> => "refused";
const acceptingConnect = async (): Promise<ListenerProbe> => "accepted";
const unverifiedConnect = async (): Promise<ListenerProbe> => "unverified";

type ProbeConnect = NonNullable<Parameters<typeof probeHttpEndpoint>[3]>;

/** A connect seam whose stub socket drives the real probe handlers. */
function stubConnect(
  behavior: (emit: { timeout: () => void; error: (error: NodeJS.ErrnoException) => void }) => void,
): ProbeConnect {
  return ((_options: { host: string; port: number; family: number }) => {
    const handlers: Record<string, (...args: any[]) => void> = {};
    const socket = {
      setTimeout(_ms: number, callback: () => void) { handlers.timeout = callback; },
      once(event: string, callback: (...args: any[]) => void) { handlers[event] = callback; },
      destroy() {},
    };
    queueMicrotask(() => behavior({
      timeout: () => handlers.timeout?.(),
      error: (error) => handlers.error?.(error),
    }));
    return socket;
  }) as unknown as ProbeConnect;
}

const DIAL = { address: "127.0.0.1", family: 4 as const };

describe("flair#3324 — the HTTP endpoint's owner decides", () => {
  test("own pid only is OK on the Linux reader", async () => {
    const verdict = await decideHttpListenerOwner(ENDPOINT, DIAL, OWN, { ...linuxIo([OWN]), connect: refusingConnect });
    expect(verdict.kind).toBe("own");
    if (verdict.kind === "own") expect(verdict.foreign).toEqual([]);
  });

  test("own pid only is OK on the lsof reader", async () => {
    const verdict = await decideHttpListenerOwner(ENDPOINT, DIAL, OWN, { ...lsofIo([OWN]), connect: refusingConnect });
    expect(verdict.kind).toBe("own");
  });

  test("a foreign pid only is a mismatch naming the holder", async () => {
    for (const io of [linuxIo([FOREIGN]), lsofIo([FOREIGN])]) {
      const verdict = await decideHttpListenerOwner(ENDPOINT, DIAL, OWN, { ...io, connect: refusingConnect });
      expect(verdict).toEqual({ kind: "foreign", port: PORT, holderPids: [FOREIGN], ownPid: OWN });
    }
  });

  test("own plus a foreign listener is OK and reports the foreign socket", async () => {
    for (const io of [linuxIo([OWN, FOREIGN]), lsofIo([OWN, FOREIGN])]) {
      const verdict = await decideHttpListenerOwner(ENDPOINT, DIAL, OWN, { ...io, connect: refusingConnect });
      expect(verdict.kind).toBe("own");
      if (verdict.kind === "own") expect(verdict.foreign.map((s) => s.pid)).toEqual([FOREIGN]);
    }
  });

  test("an empty lsof result is no listener; a missing lsof is unavailable", async () => {
    const empty = await decideHttpListenerOwner(ENDPOINT, DIAL, OWN, { ...lsofEmpty(), connect: refusingConnect });
    expect(empty.kind).toBe("no-listener");
    const errored = await decideHttpListenerOwner(ENDPOINT, DIAL, OWN, { ...lsofToolError(), connect: refusingConnect });
    expect(errored.kind).toBe("unavailable");
    if (errored.kind === "unavailable") expect(errored.reason).toContain("does not exist");
  });

  test("an lsof that exits 1 with a message on stderr is unavailable, quoting it, never no listener", async () => {
    const failed = await decideHttpListenerOwner(ENDPOINT, DIAL, OWN, { ...lsofFailing(), connect: refusingConnect });
    expect(failed.kind).toBe("unavailable");
    if (failed.kind === "unavailable") expect(failed.reason).toContain("exited 1: lsof: unknown service x for tcp");
  });

  test("the absolute-path runner keeps a failing program's stderr on the error", () => {
    let caught: any;
    try {
      ABSOLUTE_TOOL_IO.run("/bin/ls", ["/nonexistent-flair-3379"]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    expect(String(caught?.stderr ?? "")).toContain("nonexistent-flair-3379");
  });

  test("a line the reader cannot attribute is unavailable, even alongside own", async () => {
    for (const io of [linuxIo([OWN], { extraInode: "999" }), lsofIo([OWN], `p${OWN}\ntIPv4\nn127.0.0.1:${PORT}\npnot-a-pid\n`)]) {
      const verdict = await decideHttpListenerOwner(ENDPOINT, DIAL, OWN, { ...io, connect: refusingConnect });
      expect(verdict.kind).toBe("unavailable");
    }
  });

  test("a successful connect with zero attributed pids is unavailable, never no listener", async () => {
    for (const io of [linuxIo([]), lsofEmpty()]) {
      const verdict = await decideHttpListenerOwner(ENDPOINT, DIAL, OWN, { ...io, connect: acceptingConnect });
      expect(verdict.kind).toBe("unavailable");
    }
  });

  test("an unknown own pid is unavailable, never a mismatch", async () => {
    for (const io of [linuxIo([OWN]), lsofIo([OWN])]) {
      const verdict = await decideHttpListenerOwner(ENDPOINT, DIAL, null, { ...io, connect: refusingConnect });
      expect(verdict.kind).toBe("unavailable");
    }
  });

  test("the start message names the holder and the remedy", async () => {
    const verdict = await decideHttpListenerOwner(ENDPOINT, DIAL, OWN, { ...lsofIo([FOREIGN]), connect: refusingConnect });
    const message = formatHttpListenerOwnerMessage(verdict, { dataDir: "/data", commandFor: () => "/usr/bin/node server.js" });
    expect(message).toContain(`HTTP port ${PORT} is held by process ${FOREIGN}`);
    expect(message).toContain(`this instance's Harper (pid ${OWN})`);
    expect(message).toContain("flair restart");
  });
});

describe("flair#3324 — the owner matcher follows the address a client dials", () => {
  test("Darwin wildcard foreign holder is a mismatch", async () => {
    const verdict = await decideHttpListenerOwner(ENDPOINT, DIAL, OWN, {
      ...lsofIo([], `p${FOREIGN}\ntIPv4\nn0.0.0.0:${PORT}\n`),
      connect: refusingConnect,
    });
    expect(verdict).toEqual({ kind: "foreign", port: PORT, holderPids: [FOREIGN], ownPid: OWN });
  });

  test("IPv4 dial served by dual-stack wildcard is attributed", async () => {
    const verdict = await decideHttpListenerOwner(ENDPOINT, DIAL, OWN, {
      ...lsofIo([], `p${FOREIGN}\ntIPv6\nn[::]:${PORT}\n`),
      connect: acceptingConnect,
    });
    expect(verdict).toEqual({ kind: "foreign", port: PORT, holderPids: [FOREIGN], ownPid: OWN });
  });
});

describe("flair#3324 — the probe is tri-state", () => {
  test("a refused connection is no listener", async () => {
    const verdict = await decideHttpListenerOwner(ENDPOINT, DIAL, OWN, { ...linuxIo([]), connect: refusingConnect });
    expect(verdict.kind).toBe("no-listener");
  });

  test("an unverified probe result with no socket on the port is unavailable", async () => {
    const verdict = await decideHttpListenerOwner(ENDPOINT, DIAL, OWN, { ...linuxIo([]), connect: unverifiedConnect });
    expect(verdict.kind).toBe("unavailable");
    const message = formatHttpListenerOwnerMessage(verdict);
    expect(message).not.toBeNull();
    expect(message).toContain("The start continues");
  });

  test("sockets on the port that do not accept the dial are never no listener", async () => {
    const verdict = await decideHttpListenerOwner(ENDPOINT, DIAL, OWN, {
      ...lsofIo([], `p${FOREIGN}\ntIPv6\nn[::1]:${PORT}\n`),
      connect: refusingConnect,
    });
    expect(verdict.kind).toBe("unavailable");
  });
});

describe("flair#3324 — the real TCP probe is tri-state", () => {
  test("a listening IPv4 socket is accepted", async () => {
    const server = createServer((socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      expect(await probeHttpEndpoint(DIAL, port)).toBe("accepted");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 10_000);

  test("a bound and closed port is refused", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(await probeHttpEndpoint(DIAL, port)).toBe("refused");
  }, 10_000);

  test("a stub socket whose timeout fires is unverified", async () => {
    expect(await probeHttpEndpoint(DIAL, PORT, 500, stubConnect(({ timeout }) => timeout()))).toBe("unverified");
  });

  test("a stub socket with EHOSTUNREACH is unverified", async () => {
    expect(await probeHttpEndpoint(DIAL, PORT, 500, stubConnect(({ error }) =>
      error(Object.assign(new Error("unreachable"), { code: "EHOSTUNREACH" }))))).toBe("unverified");
  });

  test("a stub socket with ECONNREFUSED is refused", async () => {
    expect(await probeHttpEndpoint(DIAL, PORT, 500, stubConnect(({ error }) =>
      error(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }))))).toBe("refused");
  });
});

describe("flair#3324 — the holder line is safe for a terminal", () => {
  test("holder command is one safe bounded line", () => {
    const noisy = `node\u0000${"x".repeat(300)}\u001b[2J\u0007`;
    const shown = formatHolderCommand(noisy);
    expect(shown).not.toContain("\u0000");
    expect(shown).not.toContain("\u001b");
    expect(shown).toContain(" ");
    expect(shown.length).toBeLessThanOrEqual(120);
    expect(formatHttpListenerHolder(PORT, [FOREIGN], OWN, () => null)).toContain("(exited)");
  });

  test("a short holder command with terminal controls is printed escaped in the start message", () => {
    const message = formatHttpListenerOwnerMessage(
      { kind: "foreign", port: PORT, holderPids: [FOREIGN], ownPid: OWN },
      { dataDir: "/data", commandFor: () => "node\u001b[2J\u0007 srv" },
    ) ?? "";
    expect(message).toContain(`process ${FOREIGN} (node\\u{1b}[2J\\u{07} srv)`);
    expect(message).not.toContain("\u001b");
    expect(message).not.toContain("\u0007");
  });

  test("the unavailable message carries the reader remedy once", () => {
    const message = formatHttpListenerOwnerMessage({
      kind: "unavailable",
      reason: "lsof does not exist",
      remedy: "install lsof",
    });
    expect(message).not.toBeNull();
    const text = message ?? "";
    expect(text.split("install lsof").length - 1).toBe(1);
    expect(text).not.toContain("iproute2");
  });
});

describe("flair#3324 — real sockets on the dialled address", () => {
  const children: Array<ReturnType<typeof Bun.spawn>> = [];
  let root: string | undefined;

  afterEach(async () => {
    for (const child of children.splice(0)) {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      await child.exited;
    }
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = undefined;
    }
  });

  test("an IPv4 dial names the IPv4 holder, not the IPv6 listener", async () => {
    root = mkdtempSync(join(tmpdir(), "flair-3324-real-"));
    const ready = join(root, "ipv6.port");
    const v6 = Bun.spawn([process.execPath, "-e", `
      const net = require("node:net");
      const { writeFileSync } = require("node:fs");
      const server = net.createServer((s) => s.end());
      server.listen(0, "::1", () => writeFileSync(process.argv[1], String(server.address().port)));
      setInterval(() => {}, 1000);
    `, ready], { stdout: "ignore", stderr: "pipe" });
    children.push(v6);
    const port = await (async () => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        try {
          const value = Number(readFileSync(ready, "utf8"));
          if (Number.isSafeInteger(value) && value > 0) return value;
        } catch { /* not written yet */ }
        await Bun.sleep(20);
      }
      throw new Error("IPv6 child did not bind");
    })();
    const v4Ready = join(root, "ipv4.ready");
    const v4 = Bun.spawn([process.execPath, "-e", `
      const net = require("node:net");
      const { writeFileSync } = require("node:fs");
      const server = net.createServer((s) => s.end());
      server.listen(Number(process.argv[2]), "127.0.0.1", () => writeFileSync(process.argv[1], "ready"));
      setInterval(() => {}, 1000);
    `, v4Ready, String(port)], { stdout: "ignore", stderr: "pipe" });
    children.push(v4);
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        if (readFileSync(v4Ready, "utf8") === "ready") break;
      } catch { /* not written yet */ }
      await Bun.sleep(20);
    }
    const verdict = await decideHttpListenerOwner(
      { port },
      { address: "127.0.0.1", family: 4 },
      v6.pid,
    );
    expect(verdict).toEqual({ kind: "foreign", port, holderPids: [v4.pid], ownPid: v6.pid });
  }, 30_000);

  test("an IPv6-only `::` socket loses an IPv4 dial to an IPv4 socket on the same port", async () => {
    root = mkdtempSync(join(tmpdir(), "flair-3324-v6only-"));
    const ready = join(root, "v6.port");
    const v6 = Bun.spawn([process.execPath, "-e", `
      const net = require("node:net");
      const { writeFileSync } = require("node:fs");
      const server = net.createServer((s) => s.end());
      server.listen({ port: 0, host: "::", ipv6Only: true }, () => writeFileSync(process.argv[1], String(server.address().port)));
      setInterval(() => {}, 1000);
    `, ready], { stdout: "ignore", stderr: "pipe" });
    children.push(v6);
    const port = await (async () => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        try {
          const value = Number(readFileSync(ready, "utf8"));
          if (Number.isSafeInteger(value) && value > 0) return value;
        } catch { /* not written yet */ }
        await Bun.sleep(20);
      }
      throw new Error("IPv6-only child did not bind");
    })();
    const v4Ready = join(root, "v4.ready");
    const v4 = Bun.spawn([process.execPath, "-e", `
      const net = require("node:net");
      const { writeFileSync } = require("node:fs");
      const server = net.createServer((s) => s.end());
      server.listen(Number(process.argv[2]), "127.0.0.1", () => writeFileSync(process.argv[1], "ready"));
      setInterval(() => {}, 1000);
    `, v4Ready, String(port)], { stdout: "ignore", stderr: "pipe" });
    children.push(v4);
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        if (readFileSync(v4Ready, "utf8") === "ready") break;
      } catch { /* not written yet */ }
      await Bun.sleep(20);
    }
    const verdict = await decideHttpListenerOwner(
      { port },
      { address: "127.0.0.1", family: 4 },
      v6.pid,
    );
    expect(verdict).toEqual({ kind: "foreign", port, holderPids: [v4.pid], ownPid: v6.pid });
  }, 30_000);
});
