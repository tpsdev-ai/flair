import { describe, expect, spyOn, test } from "bun:test";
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

  test("does not follow redirects while polling readiness", async () => {
    let targetHits = 0;
    const target = createServer((_req, res) => {
      targetHits++;
      res.writeHead(200).end();
    });
    await new Promise<void>((resolve, reject) => {
      target.once("error", reject);
      target.listen(0, "127.0.0.1", resolve);
    });
    const targetAddr = target.address();
    if (!targetAddr || typeof targetAddr === "string") throw new Error("Expected a TCP address");

    const seen: Seen[] = [];
    const redirector = createServer((request, response) => {
      seen.push({ method: request.method, url: request.url, headers: request.headers });
      response.writeHead(302, { Location: `http://127.0.0.1:${targetAddr.port}/Health` }).end();
    });
    await new Promise<void>((resolve, reject) => {
      redirector.once("error", reject);
      redirector.listen(0, "127.0.0.1", resolve);
    });
    const redirAddr = redirector.address();
    if (!redirAddr || typeof redirAddr === "string") throw new Error("Expected a TCP address");

    try {
      await expect(waitForHealth(redirAddr.port, "readiness-user", "readiness-password", 400)).rejects.toThrow(/did not respond within 400ms/);
      expectCredentialFreeHealthGets(seen);
      expect(targetHits).toBe(0);
    } finally {
      redirector.closeAllConnections();
      target.closeAllConnections();
      await Promise.all([
        new Promise<void>((resolve) => redirector.close(() => resolve())),
        new Promise<void>((resolve) => target.close(() => resolve())),
      ]);
    }
  });

  test("clamps hung requests to the deadline", async () => {
    let requests = 0;
    const hung = createServer(() => {
      requests += 1;
      // Accept connection and never respond.
    });
    await new Promise<void>((resolve, reject) => {
      hung.once("error", reject);
      hung.listen(0, "127.0.0.1", resolve);
    });
    const addr = hung.address();
    if (!addr || typeof addr === "string") throw new Error("Expected a TCP address");

    try {
      const start = Date.now();
      await expect(waitForHealth(addr.port, "readiness-user", "readiness-password", 300)).rejects.toThrow(/did not respond within 300ms/);
      const elapsed = Date.now() - start;
      expect(elapsed).toBeLessThan(650);
      expect(requests).toBeGreaterThanOrEqual(1);
    } finally {
      hung.closeAllConnections();
      await new Promise<void>((resolve) => hung.close(() => resolve()));
    }
  });

  test("rejects near the deadline when the server only returns 503 and the deadline is shorter than the poll interval", async () => {
    let requests = 0;
    const server = createServer((_req, res) => {
      requests += 1;
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false }));
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected a TCP address");

    try {
      const start = Date.now();
      await expect(waitForHealth(addr.port, "readiness-user", "readiness-password", 300)).rejects.toThrow(/did not respond within 300ms/);
      const elapsed = Date.now() - start;
      expect(elapsed).toBeGreaterThanOrEqual(250);
      expect(elapsed).toBeLessThan(480);
      expect(requests).toBeGreaterThanOrEqual(1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("rejects near the deadline and sends no request when beforeRequest never settles", async () => {
    let requests = 0;
    const server = createServer((_req, res) => {
      requests += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected a TCP address");

    let hookCalls = 0;
    try {
      const start = Date.now();
      await expect(
        waitForHealth(addr.port, "readiness-user", "readiness-password", 250, () => {
          hookCalls += 1;
          return new Promise<void>(() => {});
        }),
      ).rejects.toThrow(/did not respond within 250ms/);
      const elapsed = Date.now() - start;
      expect(hookCalls).toBe(1);
      expect(elapsed).toBeGreaterThanOrEqual(200);
      expect(elapsed).toBeLessThan(600);
      expect(requests).toBe(0);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 2_000);

  test("arms the beforeRequest deadline timer before running synchronous hook work", async () => {
    let requests = 0;
    const server = createServer((_req, res) => {
      requests += 1;
      res.writeHead(200).end();
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected a TCP address");

    let hookCalls = 0;
    try {
      const start = Date.now();
      await expect(
        waitForHealth(addr.port, "readiness-user", "readiness-password", 250, () => {
          hookCalls += 1;
          const until = Date.now() + 150;
          while (Date.now() < until) { /* synchronous pre-await work */ }
          return new Promise<void>(() => {});
        }),
      ).rejects.toThrow(/did not respond within 250ms/);
      const elapsed = Date.now() - start;
      expect(hookCalls).toBe(1);
      expect(elapsed).toBeGreaterThanOrEqual(200);
      expect(elapsed).toBeLessThan(400);
      expect(requests).toBe(0);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 2_000);

  test("a first-attempt beforeRequest timeout makes zero fetch calls even when Date.now still shows time left", async () => {
    let fetchCalls = 0;
    let hookCalls = 0;
    let fakeNow = 10_000;
    const nowSpy = spyOn(Date, "now").mockImplementation(() => fakeNow);
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => {
      fetchCalls += 1;
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch);

    try {
      await expect(
        waitForHealth(19926, "readiness-user", "readiness-password", 50, () => {
          hookCalls += 1;
          return new Promise<void>(() => {});
        }),
      ).rejects.toThrow(/did not respond within 50ms/);
      expect(hookCalls).toBe(1);
      expect(fetchCalls).toBe(0);
    } finally {
      nowSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  }, 2_000);

  test("clamps the hook timeout, fetch timeout, and poll sleep across retries to the time remaining", async () => {
    let fakeNow = 50_000;
    let phase: "hook" | "fetch" | "sleep" = "hook";
    let attempt = 0;
    const hookTimeouts: number[] = [];
    const hookHandles: Array<{ cleared: boolean }> = [];
    const abortTimeouts: number[] = [];
    const sleepDelays: number[] = [];
    const origAbortTimeout = AbortSignal.timeout;

    const nowSpy = spyOn(Date, "now").mockImplementation(() => fakeNow);
    const abortSpy = spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      abortTimeouts.push(ms);
      return origAbortTimeout.call(AbortSignal, ms);
    });
    const setTimeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((fn: any, delay?: number, ...args: any[]) => {
      if (phase === "hook") {
        hookTimeouts.push(Number(delay));
        const handle = { cleared: false };
        hookHandles.push(handle);
        return handle as unknown as ReturnType<typeof setTimeout>;
      }
      if (phase === "sleep") {
        const ms = Number(delay);
        sleepDelays.push(ms);
        fakeNow += ms;
        phase = "hook";
        queueMicrotask(() => fn(...args));
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }
      throw new Error(`unexpected setTimeout in phase=${phase} delay=${delay}`);
    }) as typeof setTimeout);
    const clearTimeoutSpy = spyOn(globalThis, "clearTimeout").mockImplementation(((handle?: ReturnType<typeof setTimeout>) => {
      if (handle && typeof handle === "object" && "cleared" in handle) {
        (handle as unknown as { cleared: boolean }).cleared = true;
      }
    }) as typeof clearTimeout);
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => {
      fakeNow += attempt === 1 ? 250 : 100;
      phase = "sleep";
      return new Response("", { status: 503 });
    }) as unknown as typeof fetch);

    try {
      await expect(
        waitForHealth(19926, "readiness-user", "readiness-password", 1_500, async () => {
          attempt += 1;
          fakeNow += attempt === 1 ? 350 : 100;
          phase = "fetch";
        }),
      ).rejects.toThrow(/did not respond within 1500ms/);
      expect(hookTimeouts).toEqual([1_500, 400]);
      expect(abortTimeouts).toEqual([1_150, 300]);
      expect(sleepDelays).toEqual([500, 200]);
      expect(hookHandles[0]?.cleared).toBe(true);
    } finally {
      nowSpy.mockRestore();
      abortSpy.mockRestore();
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  });
});
