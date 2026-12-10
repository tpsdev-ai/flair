/**
 * readiness-deadline-redirect-3358.test.ts — readiness polling (`waitForHealth`)
 * does not follow a redirect from /Health, and rejects within a small margin of
 * its deadline whichever stage is waiting: the request, the poll interval or
 * the pre-request hook.
 */
import { describe, expect, test } from "bun:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { waitForHealth } from "../../src/cli.ts";

/** How far past its deadline a rejection may arrive. */
const MARGIN_MS = 250;

/** A local server whose handler is `handle`; `run` gets its port and the paths it received. */
async function withServer(
  handle: (request: IncomingMessage, response: ServerResponse) => void,
  run: (port: number, paths: string[]) => Promise<void>,
): Promise<void> {
  const paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url ?? "");
    handle(request, response);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP address");
    await run(address.port, paths);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

/** A readiness call still pending this long fails its test instead of hanging the run. */
const GUARD_MS = 3000;

/** Milliseconds from now until `promise` rejects matching `pattern`; fails if it resolves or is still pending after GUARD_MS. */
async function msUntilRejected(promise: Promise<unknown>, pattern: RegExp): Promise<number> {
  const start = Date.now();
  let guard: ReturnType<typeof setTimeout> | undefined;
  const bounded = Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      guard = setTimeout(() => reject(new Error(`still pending after ${GUARD_MS}ms`)), GUARD_MS);
    }),
  ]);
  try {
    await expect(bounded).rejects.toThrow(pattern);
  } finally {
    clearTimeout(guard);
  }
  return Date.now() - start;
}

describe("readiness polling: redirects and the deadline", () => {
  test("a redirect from /Health never resolves readiness, and the redirect target receives no request", async () => {
    await withServer((_request, response) => response.writeHead(200).end(), async (targetPort, targetPaths) => {
      await withServer(
        (_request, response) => response.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/Health` }).end(),
        async (port, paths) => {
          await expect(waitForHealth(port, "readiness-user", "readiness-password", 700)).rejects.toThrow(/did not respond within 700ms/);
          expect(paths.length).toBeGreaterThan(0);
          expect(targetPaths).toEqual([]);
        },
      );
    });
  });

  test("a server that accepts the connection and never answers rejects within a small margin of the deadline", async () => {
    await withServer(() => { /* never answers */ }, async (port, paths) => {
      const elapsed = await msUntilRejected(waitForHealth(port, "readiness-user", "readiness-password", 700), /did not respond within 700ms/);
      expect(paths.length).toBeGreaterThan(0);
      expect(elapsed).toBeLessThan(700 + MARGIN_MS);
    });
  });

  test("a server that only answers 503 rejects within a small margin of the deadline, not after a full poll interval", async () => {
    await withServer((_request, response) => response.writeHead(503).end(), async (port) => {
      const elapsed = await msUntilRejected(waitForHealth(port, "readiness-user", "readiness-password", 1200), /did not respond within 1200ms/);
      expect(elapsed).toBeGreaterThanOrEqual(1200);
      expect(elapsed).toBeLessThan(1200 + MARGIN_MS);
    });
  });

  test("a pre-request hook that never settles rejects within a small margin of the deadline, and no request is sent", async () => {
    await withServer((_request, response) => response.writeHead(200).end(), async (port, paths) => {
      const hook = () => new Promise<void>(() => { /* never settles */ });
      const elapsed = await msUntilRejected(waitForHealth(port, "readiness-user", "readiness-password", 700, hook), /did not respond within 700ms/);
      expect(elapsed).toBeLessThan(700 + MARGIN_MS);
      expect(paths).toEqual([]);
    });
  });

  test("a pre-request hook's own error still propagates", async () => {
    await withServer((_request, response) => response.writeHead(200).end(), async (port, paths) => {
      const hook = async () => { throw new Error("hook refused"); };
      await expect(waitForHealth(port, "readiness-user", "readiness-password", 700, hook)).rejects.toThrow("hook refused");
      expect(paths).toEqual([]);
    });
  });
});
