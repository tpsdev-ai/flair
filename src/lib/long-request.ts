/**
 * One request that may take longer than `fetch` waits (flair#3643). Without
 * `long` it is the global `fetch`.
 */
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";

/** Node's `fetch` ends a request after 300 s without response headers, and after 300 s between two parts of the body. */
export const FETCH_WAIT_LIMIT_MS = 300_000;

/** The time `fetch` allows for a connection, and the code of its error (connect-phase.ts). */
const CONNECT_LIMIT_MS = 10_000;
const CONNECT_LIMIT_CODE = "UND_ERR_CONNECT_TIMEOUT";

export type SendInit = RequestInit & { long?: boolean };

/**
 * `fetch`, or with `long` a request over node:http(s) that waits until `signal` ends it, but at most 10 s for the
 * connection. A long request takes a text body and never follows a redirect: the 3xx is its answer, without a body.
 */
export async function sendFetch(input: string | URL, init: SendInit = {}): Promise<Response> {
  if (!init.long) return globalThis.fetch(input, init);
  // `Request` refuses a URL that holds a user name, as `fetch` does.
  const { url, method, headers } = new Request(input, init);
  const secure = url.startsWith("https:");
  const sent: Record<string, string> = { accept: "*/*", "accept-encoding": "identity", "user-agent": "node", ...Object.fromEntries(headers) };
  // node:http adds the length only for some methods, not for DELETE.
  if (typeof init.body === "string") sent["content-length"] = String(Buffer.byteLength(init.body));
  return new Promise((resolve, reject) => {
    const req = (secure ? httpsRequest : httpRequest)(url, {
      method, headers: sent, signal: init.signal ?? undefined,
    }, (res) => {
      const status = res.statusCode!;
      const bodiless = status === 204 || status === 205 || (status >= 300 && status < 400);
      // An answer can come before the request body is sent. Stop sending then.
      res.once("end", () => { if (!req.writableFinished) req.destroy(); });
      try {
        resolve(new Response(bodiless ? null : Readable.toWeb(res) as unknown as ReadableStream, { status, headers: res.headers as Record<string, string> }));
        if (bodiless) res.destroy();
      } catch (err: unknown) {
        req.destroy(err as Error);
      }
    });
    const connectLimit = setTimeout(() => req.destroy(Object.assign(new Error("connect timeout"), { code: CONNECT_LIMIT_CODE })), CONNECT_LIMIT_MS);
    req.once("socket", (socket) => {
      if (socket.connecting) socket.once(secure ? "secureConnect" : "connect", () => clearTimeout(connectLimit));
      else clearTimeout(connectLimit);
    });
    // The shape of an error of `fetch`, which callers look at.
    const failed = (cause: Error) => new TypeError("fetch failed", { cause });
    req.on("error", (err) => {
      clearTimeout(connectLimit);
      reject(init.signal?.aborted ? err : failed(err));
    });
    // An unhandled 101 protocol upgrade can close the request without a response or error event.
    req.once("close", () => reject(failed(new Error("the connection closed without an answer"))));
    req.end(init.body as string | undefined);
  });
}
