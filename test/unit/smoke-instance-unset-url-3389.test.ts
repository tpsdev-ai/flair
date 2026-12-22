import { afterEach, describe, expect, test } from "bun:test";
import { resolveFlairInstance } from "../smoke/helpers/flair-instance.ts";

describe("flair#3389 — smoke helper refuses to fall back to the default port when FLAIR_TEST_URL is unset", () => {
  const savedUrl = process.env.FLAIR_TEST_URL;

  afterEach(() => {
    if (savedUrl === undefined) delete process.env.FLAIR_TEST_URL;
    else process.env.FLAIR_TEST_URL = savedUrl;
  });

  test.each([
    ["unset", undefined],
    ["empty", ""],
    ["whitespace", "   "],
    ["without a port", "http://127.0.0.1"],
  ])("stops before any request and names FLAIR_TEST_URL when %s", async (_label, value) => {
    if (value === undefined) delete process.env.FLAIR_TEST_URL;
    else process.env.FLAIR_TEST_URL = value;

    let requests = 0;
    const fetchImpl = (async () => {
      requests += 1;
      throw new Error("unexpected network request");
    }) as unknown as typeof fetch;

    await expect(resolveFlairInstance({ fetchImpl })).rejects.toThrow(/FLAIR_TEST_URL=http:\/\/127\.0\.0\.1:19926/);
    expect(requests).toBe(0);
  });

  test.each([
    ["username-only credentials", "http://admin@127.0.0.1:19926"],
    ["password-only credentials", "http://:pw@127.0.0.1:19926"],
    ["non-loopback host", "https://flair.test:19926"],
  ])("stops before any request and names FLAIR_TEST_URL when URL contains %s", async (_label, value) => {
    process.env.FLAIR_TEST_URL = value;
    let requests = 0;
    const fetchImpl = (async () => {
      requests += 1;
      throw new Error("unexpected network request");
    }) as unknown as typeof fetch;

    await expect(resolveFlairInstance({ fetchImpl })).rejects.toThrow(/FLAIR_TEST_URL/);
    expect(requests).toBe(0);
  });

  test("stops before any request when FLAIR_TEST_URL contains a backslash", async () => {
    process.env.FLAIR_TEST_URL = "http://127.0.0.1:19926/path\\probe";
    let requests = 0;
    const fetchImpl = (async () => {
      requests += 1;
      throw new Error("unexpected network request");
    }) as unknown as typeof fetch;

    await expect(resolveFlairInstance({ fetchImpl })).rejects.toThrow(/FLAIR_TEST_URL must not contain a backslash/);
    expect(requests).toBe(0);
  });

  test.each([
    "http://127.0.0.1:19926",
    "http://localhost:19926",
    "http://[::1]:19926",
  ])("uses loopback opsUrl for accepted loopback URL %s", async (url) => {
    process.env.FLAIR_TEST_URL = url;
    const requestedUrls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      requestedUrls.push(String(input));
      return new Response(JSON.stringify({ status: "ok" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const instance = await resolveFlairInstance({ fetchImpl });
    expect(instance.baseUrl).toBe(url);
    expect(instance.opsUrl).toBe("http://127.0.0.1:19925");
    expect(requestedUrls).toEqual([`${url}/Health`]);
  });
});
