/**
 * smoke-flair-instance-url-3389.test.ts — the smoke helper's instance comes
 * from FLAIR_TEST_URL, with no default port (flair#3389).
 *
 * Each case injects its own `env`, so `process.env` is not mutated.
 */
import { describe, expect, test } from "bun:test";
import { resolveFlairInstance } from "../smoke/helpers/flair-instance.ts";

function recordingFetch(urls: string[]): typeof fetch {
  return (async (input: string | URL | Request) => {
    urls.push(String(input));
    return new Response("ok", { status: 200 });
  }) as typeof fetch;
}

async function rejected(opts: Parameters<typeof resolveFlairInstance>[0]): Promise<Error> {
  const error = await resolveFlairInstance(opts).then(() => null, (err: Error) => err);
  if (error === null) throw new Error("expected resolveFlairInstance to reject");
  return error;
}

describe("flair#3389 — smoke instance resolution needs FLAIR_TEST_URL", () => {
  test("unset: rejects, names the variable, sends no request", async () => {
    const urls: string[] = [];
    const error = await rejected({ env: {}, fetchImpl: recordingFetch(urls) });
    expect(error.message).toContain("FLAIR_TEST_URL");
    expect(error.message).toContain("FLAIR_TEST_URL=http://127.0.0.1:<port>");
    expect(urls.length).toBe(0);
  });

  test("empty string: rejects, names the variable, sends no request", async () => {
    const urls: string[] = [];
    const error = await rejected({ env: { FLAIR_TEST_URL: "" }, fetchImpl: recordingFetch(urls) });
    expect(error.message).toContain("FLAIR_TEST_URL");
    expect(error.message).toContain("FLAIR_TEST_URL=http://127.0.0.1:<port>");
    expect(urls.length).toBe(0);
  });

  test("set: resolves that base URL and its ops port", async () => {
    const urls: string[] = [];
    const instance = await resolveFlairInstance({
      env: { FLAIR_TEST_URL: "http://127.0.0.1:19926" },
      fetchImpl: recordingFetch(urls),
    });
    expect(instance.baseUrl).toBe("http://127.0.0.1:19926");
    expect(instance.opsUrl).toBe("http://127.0.0.1:19925");
    expect(urls).toEqual(["http://127.0.0.1:19926/Health"]);
  });
});
