import { expect, test } from "bun:test";
import { flairResponseReady, waitForFlairReady, type FlairReadinessPhase } from "../helpers/flair-readiness";
import { checkHttpPortOwner, PortInUseError } from "../helpers/harper-http-owner";

const schema = { Memory: {}, Agent: {}, Relationship: {} };
const urls = { httpURL: "http://127.0.0.1:41001", opsURL: "http://127.0.0.1:41000" };

for (const phase of ["Flair schema", "Flair route"] as FlairReadinessPhase[]) {
  test(`${phase} requires a successful response with the expected body`, async () => {
    const body = phase === "Flair schema" ? schema : { ok: true };
    for (const status of [400, 401, 404, 503]) {
      expect(await flairResponseReady(phase, Response.json(body, { status }))).toBe(false);
    }
    for (const text of ["not json", "null", "[]", "{}"]) {
      expect(await flairResponseReady(phase, new Response(text))).toBe(false);
    }
    expect(await flairResponseReady(phase, Response.json(body))).toBe(true);
  });
}

test("schema waits for Memory, Agent and Relationship table descriptions", async () => {
  for (const name of Object.keys(schema)) {
    for (const value of [undefined, null, [], "table"]) {
      expect(await flairResponseReady("Flair schema", Response.json({ ...schema, [name]: value }))).toBe(false);
    }
  }
});

test("route requires ok true without waiting for migration state", async () => {
  for (const ok of [undefined, false, "true"]) {
    expect(await flairResponseReady("Flair route", Response.json({ ok }))).toBe(false);
  }
  for (const cyclePhase of ["scheduled", "running", "done"]) {
    expect(await flairResponseReady("Flair route", Response.json({ ok: true, migrations: { cyclePhase } }))).toBe(true);
  }
});

test("readiness polls authenticated schema then route through HTTP errors", async () => {
  const replies = [new Response("Not found", { status: 404 }),
    new Response("database 'flair' does not exist", { status: 400 }),
    Response.json({ Memory: {}, Agent: {} }), Response.json(schema),
    new Response("Unauthorized", { status: 401 }), new Response("Not found", { status: 404 }),
    Response.json({ ok: true, migrations: { cyclePhase: "running" } })];
  const paths: string[] = [];
  await waitForFlairReady({ ...urls, timeoutMs: 1000, pollMs: 1, request: async (url, init) => {
    paths.push(new URL(url).pathname);
    expect(init.headers).toEqual({ Authorization: `Basic ${btoa("admin:test123")}`, "Content-Type": "application/json" });
    expect(init.method).toBe(url === urls.opsURL ? "POST" : "GET");
    if (url === urls.opsURL) expect(JSON.parse(init.body as string)).toEqual({ operation: "describe_database", database: "flair" });
    return replies.shift()!;
  } });
  expect(paths).toEqual(["/", "/", "/", "/", "/HealthDetail", "/HealthDetail", "/HealthDetail"]);
});

test("schema timeout reports phase, response and captured Harper output", async () => {
  let elapsed = 0;
  await expect(waitForFlairReady({ ...urls, timeoutMs: 30, pollMs: 1, now: () => elapsed,
    request: async () => { elapsed += 10; return new Response("database 'flair' does not exist", { status: 400 }); },
    getLog: () => "startup evidence",
  })).rejects.toThrow(/\d+ms elapsed, stopped in phase: Flair schema.*Last response: HTTP 400: database 'flair' does not exist.*Harper log:\nstartup evidence/s);
});

test("schema and route share the deadline", async () => {
  let elapsed = 0;
  const paths: string[] = [];
  await expect(waitForFlairReady({ ...urls, timeoutMs: 200, pollMs: 1, now: () => elapsed, request: async url => {
    paths.push(new URL(url).pathname);
    elapsed += url === urls.opsURL ? 130 : 80;
    return url === urls.opsURL ? Response.json(schema) : new Response("Not found", { status: 404 });
  } })).rejects.toThrow(/210ms elapsed, stopped in phase: Flair route.*HTTP 404: Not found/s);
  expect(paths).toEqual(["/", "/HealthDetail"]);
});

test("a route response needs a verified Harper listener", async () => {
  let elapsed = 0;
  await expect(waitForFlairReady({ ...urls, timeoutMs: 30, pollMs: 1, now: () => elapsed,
    checkHttpInstance: () => false,
    request: async url => { elapsed += 10; return Response.json(url === urls.opsURL ? schema : { ok: true }); },
  })).rejects.toThrow(/Flair route.*HTTP port 41001 has no verified Harper listener/s);
});

for (const finalOwns of [true, false]) {
  test(`timeout reports the final ownership probe returning ${finalOwns}`, async () => {
    let elapsed = 0;
    let probes = 0;
    const error = await waitForFlairReady({ ...urls, timeoutMs: 10, pollMs: 0, now: () => elapsed,
      checkHttpInstance: () => ++probes === 1 ? !finalOwns : finalOwns,
      request: async () => { elapsed = 10; return new Response("not ready", { status: 404 }); },
    }).then(() => undefined, err => err as Error);
    expect(probes).toBe(2);
    expect(error).toBeInstanceOf(Error);
    expect(error!.message.includes("has no verified Harper listener")).toBe(!finalOwns);
  });
}

test("route accepts the configured refusal and no other 503", async () => {
  const refusal = { error: "multi_worker_unsupported", workerCount: 2 };
  expect(await flairResponseReady("Flair route", Response.json(refusal, { status: 503 }), "multi_worker_unsupported")).toBe(true);
  expect(await flairResponseReady("Flair route", Response.json({ ok: true }), "multi_worker_unsupported")).toBe(true);
  expect(await flairResponseReady("Flair route", Response.json(refusal, { status: 503 }))).toBe(false);
  expect(await flairResponseReady("Flair route", Response.json({ error: "migrations_pending" }, { status: 503 }), "multi_worker_unsupported")).toBe(false);
  expect(await flairResponseReady("Flair route", new Response("not json", { status: 503 }), "multi_worker_unsupported")).toBe(false);
  expect(await flairResponseReady("Flair route", Response.json(refusal, { status: 500 }), "multi_worker_unsupported")).toBe(false);
  expect(await flairResponseReady("Flair schema", Response.json(refusal, { status: 503 }), "multi_worker_unsupported")).toBe(false);
});

test("a route response is refused when no listener remains after the response", async () => {
  // The route request is answered, then no listener remains on the port;
  // the post-response sample is not Harper, so the route must not be accepted.
  let elapsed = 0;
  let routeResponses = 0;
  let sampledAfterResponse = false;
  await expect(waitForFlairReady({ ...urls, timeoutMs: 40, pollMs: 1, now: () => elapsed,
    checkHttpInstance: () => {
      if (routeResponses > 0 && !sampledAfterResponse) {
        sampledAfterResponse = true;
        return { owned: false };
      }
      return { owned: true };
    },
    request: async url => {
      elapsed += 10;
      if (url !== urls.opsURL) { routeResponses++; sampledAfterResponse = false; }
      return url === urls.opsURL ? Response.json(schema) : Response.json({ ok: true });
    },
  })).rejects.toThrow(/stopped in phase: Flair route/s);

  // Harper answers both samples: the route is ready.
  let probes = 0;
  elapsed = 0;
  await waitForFlairReady({ ...urls, timeoutMs: 40, pollMs: 1, now: () => elapsed,
    checkHttpInstance: () => { probes++; return { owned: true }; },
    request: async url => {
      elapsed += 10;
      return url === urls.opsURL ? Response.json(schema) : Response.json({ ok: true });
    },
  });
  expect(probes).toBe(3);
});

test("a foreign post-response listener propagates PortInUseError after one route request", async () => {
  let elapsed = 0;
  let routeRequests = 0;
  let responseSent = false;
  const error = await waitForFlairReady({ ...urls, timeoutMs: 40, pollMs: 0, now: () => elapsed,
    checkProcess: () => { if (responseSent) throw new Error("Harper exited after the route response"); },
    checkHttpInstance: () => checkHttpPortOwner(41001, 101, () => ({
      pids: [responseSent ? 202 : 101], available: true, detail: "listener fixture", lines: [], unidentified: 0,
    })),
    request: async url => {
      elapsed += 10;
      if (url === urls.opsURL) return Response.json(schema);
      routeRequests++;
      responseSent = true;
      return Response.json({ ok: true });
    },
  }).then(() => undefined, err => err);
  expect(error).toBeInstanceOf(PortInUseError);
  expect(routeRequests).toBe(1);
});
