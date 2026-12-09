import { describe, expect, test } from "bun:test";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { waitForHealth } from "../../src/cli.ts";

describe("readiness polling sends no credentials", () => {
  for (const status of [200, 401]) {
    test(`${status} resolves readiness without Authorization or Cookie headers`, async () => {
      const requests: IncomingHttpHeaders[] = [];
      const server = createServer((request, response) => {
        requests.push(request.headers);
        response.writeHead(status).end();
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Expected a TCP address");
        await waitForHealth(address.port, "readiness-user", "readiness-password", 2000);
        expect(requests.length).toBeGreaterThan(0);
        for (const headers of requests) {
          expect(headers.authorization).toBeUndefined();
          expect(headers.cookie).toBeUndefined();
        }
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
        });
      }
    });
  }
});
