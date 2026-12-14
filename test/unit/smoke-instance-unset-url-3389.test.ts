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
});
