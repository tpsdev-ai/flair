/**
 * simulated-instance-guard.ts — for an in-process test whose subject is not
 * the credential guard (flair#3232) but which sends a Basic or Bearer request
 * through authedRequest to a loopback endpoint: the command's guards read a
 * simulated macOS host on which one process with a Harper command line
 * listens on every port asked about, bound to the exact address each endpoint
 * names, so the guard proves any loopback HTTP and ops pair. The guards send
 * through `globalThis.fetch` at send time, so a test's own fetch mock still
 * receives the request, at the proven literal address.
 *
 * Call it in a `beforeEach`; the returned function restores real guards (call
 * it in `afterEach`).
 */
import { resetCommandInstanceGuards } from "../../src/lib/guarded-instance-fetch.ts";
import { LSOF_PATH, PS_PATH, type AbsoluteToolIo } from "../../src/lib/listener-table.ts";

const PID = 24_600;
const COMMAND_LINE = "node /simulated/node_modules/harper/dist/bin/harper.js run .";
const FORWARDER_COMMAND_LINE = "/usr/bin/socat TCP-LISTEN:9,fork TCP:198.51.100.7:9";

/** A simulated host whose one Harper-shaped process listens on every port it is asked about, on `address`. */
export function provableLoopbackIo(address: "127.0.0.1" | "::1" = "127.0.0.1"): Partial<AbsoluteToolIo> {
  return loopbackIo(COMMAND_LINE, address);
}

/** A simulated host whose one process listens on every port it is asked about, with a command line that is not Harper's. */
export function foreignLoopbackIo(address: "127.0.0.1" | "::1" = "127.0.0.1"): Partial<AbsoluteToolIo> {
  return loopbackIo(FORWARDER_COMMAND_LINE, address);
}

function loopbackIo(commandLine: string, address: "127.0.0.1" | "::1"): Partial<AbsoluteToolIo> {
  const host = address === "::1" ? "[::1]" : address;
  return {
    platform: "darwin",
    run: (file, args) => {
      if (file === LSOF_PATH) {
        const ports = args.find((a) => a.startsWith("-iTCP:"))!.slice(6).split(",");
        const lines = [`p${PID}`];
        ports.forEach((port, i) => lines.push(`f${10 + i}`, `tIPv${address === "::1" ? 6 : 4}`, `n${host}:${port}`));
        return `${lines.join("\n")}\n`;
      }
      if (file === PS_PATH && args.includes("lstart=")) return "Tue Oct 13 06:46:06 2026\n";
      if (file === PS_PATH && args.includes("command=")) return `${commandLine}\n`;
      throw Object.assign(new Error(`spawn ${file} ENOENT`), { code: "ENOENT" });
    },
    readFile: (path) => { throw new Error(`the macOS readers must not read ${path}`); },
  };
}

/**
 * Make this process's credential guards prove any loopback endpoint pair; returns the restore.
 * The guards read `env` (default: none) instead of process.env, so a proxy variable the test
 * process inherited does not decide the case.
 */
export function simulateProvableInstances(
  address: "127.0.0.1" | "::1" = "127.0.0.1",
  env: Readonly<Record<string, string | undefined>> = {},
): () => void {
  resetCommandInstanceGuards({ io: provableLoopbackIo(address), env });
  return () => resetCommandInstanceGuards();
}
