import { createConnection } from "node:net";
import type { ListenerDial } from "./http-listener-owner.js";

/**
 * The address a readiness probe dials for a configured bind host: a wildcard
 * is reached on IPv4 loopback; any other accepted host is dialled as given.
 * The owner check uses the same answer, so it checks exactly the address
 * readiness dialled.
 */
export function readinessDial(bindHost: string): ListenerDial {
  const host = ["0.0.0.0", "::", "0:0:0:0:0:0:0:0"].includes(bindHost) ? "127.0.0.1" : bindHost;
  return { address: host, family: host.includes(":") ? 6 : 4 };
}

export async function localPortState(port: number, bindHost: string, connect = createConnection): Promise<"listening" | "free" | "unknown"> {
  const host = readinessDial(bindHost).address;
  const configured = await tcpPortState(port, host, connect);
  if (host === "127.0.0.1") return configured;
  const loopback = await tcpPortState(port, "127.0.0.1", connect);
  if (configured === "listening" || loopback === "listening") return "listening";
  if (configured === "unknown" || loopback === "unknown") return "unknown";
  return "free";
}

/** An attempt without an answer in 1 s is repeated: three attempts at most (flair#3636). */
async function tcpPortState(port: number, host: string, connect: typeof createConnection): Promise<"listening" | "free" | "unknown"> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const state = await tcpAttempt(port, host, connect);
    if (state !== "no-answer") return state;
  }
  return "unknown";
}

function tcpAttempt(port: number, host: string, connect: typeof createConnection): Promise<"listening" | "free" | "unknown" | "no-answer"> {
  return new Promise((resolveState) => {
    let socket: ReturnType<typeof createConnection>;
    try {
      socket = connect({ host, port });
    } catch {
      resolveState("unknown");
      return;
    }
    const finish = (state: "listening" | "free" | "unknown" | "no-answer"): void => {
      socket.destroy();
      resolveState(state);
    };
    socket.setTimeout(1000);
    socket.once("connect", () => finish("listening"));
    socket.once("error", (error: NodeJS.ErrnoException) => finish(error.code === "ECONNREFUSED" ? "free" : "unknown"));
    socket.once("timeout", () => finish("no-answer"));
  });
}
