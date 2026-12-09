import { describe, expect, test } from "bun:test";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { waitForHealth } from "../../src/cli.ts";

type Seen = { method?: string; url?: string; headers: IncomingHttpHeaders };

/** A local server answering each request with the next status in `statuses` (the last one repeats). */
async function withHealthServer(statuses: number[], run: (port: number, seen: Seen[]) => Promise<void>): Promise<void> {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    seen.push({ method: request.method, url: request.url, headers: request.headers });
    response.writeHead(statuses[Math.min(seen.length - 1, statuses.length - 1)]).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP address");
    await run(address.port, seen);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

function expectCredentialFreeHealthGets(seen: Seen[]): void {
  expect(seen.length).toBeGreaterThan(0);
  for (const request of seen) {
    expect(request.method).toBe("GET");
    expect(request.url).toBe("/Health");
    expect(request.headers.authorization).toBeUndefined();
    expect(request.headers.cookie).toBeUndefined();
  }
}

describe("readiness polling sends no credentials", () => {
  for (const status of [200, 401]) {
    test(`${status} resolves readiness; every request is a GET of /Health without Authorization or Cookie`, async () => {
      await withHealthServer([status], async (port, seen) => {
        await waitForHealth(port, "readiness-user", "readiness-password", 2000);
        expectCredentialFreeHealthGets(seen);
      });
    });
  }

  test("a 503 keeps polling; the following 200 resolves readiness", async () => {
    await withHealthServer([503, 200], async (port, seen) => {
      await waitForHealth(port, "readiness-user", "readiness-password", 5000);
      expect(seen.length).toBeGreaterThanOrEqual(2);
      expectCredentialFreeHealthGets(seen);
    });
  });

  test("a server that only answers 503 rejects at the deadline", async () => {
    await withHealthServer([503], async (port, seen) => {
      await expect(waitForHealth(port, "readiness-user", "readiness-password", 700)).rejects.toThrow(/did not respond within 700ms/);
      expectCredentialFreeHealthGets(seen);
    });
  });
});
