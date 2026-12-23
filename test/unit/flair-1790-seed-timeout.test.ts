// flair#1790 — the ops-API seed names its failure and retries once on the
// client timeout.
//
// `seedAgentViaOpsApi` / `seedFederationInstanceViaOpsApi` used to POST through
// a single bare `fetch` under `AbortSignal.timeout(10_000)` with no catch: on a
// timeout the caller saw only an undici `DOMException [TimeoutError]` stack, and
// nothing retried. A post-restart `flair init` in the install-from-tarball smoke
// hit exactly that. See the module comment above the helpers in src/cli.ts.
//
// These tests inject `fetch` so the timing is explicit: each one records HOW
// MANY times the injected fetch was called and asserts the named outcome for
// that count. The timeout is simulated with an Error named `TimeoutError` —
// the name our own `AbortSignal.timeout` abort carries.
import { describe, test, expect } from "bun:test";
import {
  seedAgentViaOpsApi,
  seedFederationInstanceViaOpsApi,
} from "../../src/cli.js";
import { commandInstanceGuard, InstanceGuardRefusal, resetCommandInstanceGuards } from "../../src/lib/guarded-instance-fetch.js";
import { provableLoopbackIo } from "../helpers/simulated-instance-guard.ts";

/** The shape `AbortSignal.timeout` raises: a DOMException named TimeoutError. */
function timeoutError(): Error {
  const e = new Error("The operation was aborted due to timeout");
  e.name = "TimeoutError";
  return e;
}

interface FetchCall {
  url: string;
  signal?: AbortSignal;
}

/**
 * Install a scriptable global fetch; records every call (url + signal).
 *
 * flair#1790 review S1: the retry now requires the attempt's OWN signal to be
 * aborted, so this also replaces AbortSignal.timeout with a controller-backed
 * factory. `abort()` aborts the current attempt's signal (mimicking the real
 * timeout firing) before a handler throws its TimeoutError.
 */
function installFetch(
  handler: (call: FetchCall, index: number, abort: () => void) => Promise<Response> | Response,
): { calls: FetchCall[]; abort: () => void; restore: () => void } {
  const calls: FetchCall[] = [];
  const origFetch = globalThis.fetch;
  const origTimeout = (AbortSignal as any).timeout;
  let controller: AbortController | undefined;
  (AbortSignal as any).timeout = ((_ms: number) => {
    controller = new AbortController();
    return controller.signal;
  }) as any;
  const abort = () => controller?.abort();
  globalThis.fetch = (async (url: any, opts: any) => {
    const call: FetchCall = { url: String(url), signal: opts?.signal };
    calls.push(call);
    return handler(call, calls.length - 1, abort);
  }) as any;
  return {
    calls,
    abort,
    restore: () => { globalThis.fetch = origFetch; (AbortSignal as any).timeout = origTimeout; },
  };
}

/** Capture console.warn / console.log for the duration of a test. */
function captureConsole(): { warn: string[]; log: string[]; restore: () => void } {
  const warn: string[] = [];
  const log: string[] = [];
  const ow = console.warn;
  const ol = console.log;
  console.warn = (...a: unknown[]) => { warn.push(a.map(String).join(" ")); };
  console.log = (...a: unknown[]) => { log.push(a.map(String).join(" ")); };
  return { warn, log, restore: () => { console.warn = ow; console.log = ol; } };
}

/**
 * Harper's answer to an insert that wrote the agent "smoke": exactly that id
 * inserted, no skips and no error (flair#2084: a duplicate or an unconfirmed
 * success requires the stored-row read).
 */
const CONFIRMED_INSERT = JSON.stringify({ message: "inserted 1 of 1 records", inserted_hashes: ["smoke"], skipped_hashes: [] });

async function messageOf(fn: () => Promise<void>): Promise<string> {
  try {
    await fn();
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("expected the seed to throw, but it resolved");
}

describe("flair#1790 — seed retry on the OWNED timeout", () => {
  test("attempt 1 times out, attempt 2 returns duplicate → resolves; both lines are emitted; 2 insert calls, then 1 stored-row read", async () => {
    const f = installFetch((_call, i, abort) => {
      if (i === 0) { abort(); throw timeoutError(); }
      // flair#2084: a duplicate answer is followed by one read of the stored Agent row.
      if (i === 2) return new Response('[{"id":"smoke","kind":"agent"}]', { status: 200 });
      return new Response('{"error":"duplicate"}', { status: 409 });
    });
    const c = captureConsole();
    try {
      // A credential-free local call: the stored-row read is sent with the
      // global fetch (a credentialed one goes through the instance guard).
      await seedAgentViaOpsApi(19925, "smoke", "pubkey", "admin");
      // Two insert attempts, then the stored-row read.
      expect(f.calls.length).toBe(3);
      expect(c.warn.length).toBe(1);
      expect(c.warn[0]).toBe(
        "Agent seed attempt 1 timed out after 10000 ms; retrying once. Target: http://127.0.0.1:19925/ (agent 'smoke').",
      );
      expect(c.log.length).toBe(1);
      expect(c.log[0]).toMatch(/^Agent seed attempt 2 completed in \d+ ms \(already exists\); total \d+ ms\.$/);
      // A FRESH deadline per attempt: two distinct signals — and, since the
      // attempt-1 signal aborted (that is what makes the retry "owned"),
      // attempt 1's is aborted while attempt 2's fresh one is not.
      expect(f.calls[0].signal).toBeDefined();
      expect(f.calls[0].signal).not.toBe(f.calls[1].signal);
      expect(f.calls[0].signal!.aborted).toBe(true);
      expect(f.calls[1].signal!.aborted).toBe(false);
    } finally {
      c.restore();
      f.restore();
    }
  });

  test("attempt 1 succeeds → resolves on the FIRST call, logs nothing new; 1 call", async () => {
    const f = installFetch(() => new Response(CONFIRMED_INSERT, { status: 200 }));
    const c = captureConsole();
    try {
      await seedAgentViaOpsApi(19925, "smoke", "pubkey", "admin", "pw");
      expect(f.calls.length).toBe(1);
      expect(c.warn.length).toBe(0);
      expect(c.log.length).toBe(0);
    } finally {
      c.restore();
      f.restore();
    }
  });

  test("a timeout during the RESPONSE-BODY read is retried (the per-attempt deadline covers the body); 2 calls", async () => {
    const f = installFetch((_call, i, abort) => {
      if (i === 0) {
        // Headers arrived; the body read stalls and the attempt's signal aborts.
        abort();
        return { ok: true, status: 200, text: async () => { throw timeoutError(); } } as unknown as Response;
      }
      return new Response(CONFIRMED_INSERT, { status: 200 });
    });
    const c = captureConsole();
    try {
      await seedAgentViaOpsApi(19925, "smoke", "pubkey", "admin", "pw");
      expect(f.calls.length).toBe(2);
      expect(c.warn.length).toBe(1);
    } finally {
      c.restore();
      f.restore();
    }
  });

  test("both attempts time out → the concise error, naming operation/table/url/budget; 2 calls; no undici stack", async () => {
    const f = installFetch((_call, _i, abort) => { abort(); throw timeoutError(); });
    try {
      const msg = await messageOf(() =>
        seedAgentViaOpsApi(
          "http://alice:hunter2@ops.example.com:9925/seed?token=zzz",
          "smoke",
          "pubkey",
          "admin",
          "pw",
        ),
      );
      expect(f.calls.length).toBe(2);
      expect(msg).toContain(
        "Flair could not seed agent 'smoke': Operations API insert into flair.Agent at " +
          "http://ops.example.com:9925/seed timed out on both attempts (10000 ms per attempt).",
      );
      expect(msg).toContain("Inspect the target daemon's logs, then rerun the same init command.");
      expect(msg).toContain("A timed-out insert may still complete; retrying the same agent ID is supported.");
      // Sanitized target: no userinfo, no query values.
      expect(msg).not.toContain("hunter2");
      expect(msg).not.toContain("alice:");
      expect(msg).not.toContain("token=zzz");
      // Never the undici stack.
      expect(msg).not.toContain("undici");
    } finally {
      f.restore();
    }
  });

  test("the both-attempts error is flairFriendly and keeps its cause attached; 2 calls", async () => {
    const f = installFetch((_call, _i, abort) => { abort(); throw timeoutError(); });
    try {
      let err: any;
      try {
        await seedAgentViaOpsApi(19925, "smoke", "pubkey", "admin", "pw");
      } catch (e) {
        err = e;
      }
      expect(f.calls.length).toBe(2);
      expect(err.flairFriendly).toBe(true);
      expect(err.cause).toBeInstanceOf(Error);
      expect((err.cause as Error).name).toBe("TimeoutError");
    } finally {
      f.restore();
    }
  });

  test("a 401 is NOT retried and keeps the existing auth hint; 1 call", async () => {
    const f = installFetch(() => new Response('{"error":"Login failed"}', { status: 401 }));
    try {
      const msg = await messageOf(() => seedAgentViaOpsApi(19925, "smoke", "pubkey", "operator", "bad-pass"));
      expect(f.calls.length).toBe(1);
      expect(msg).toContain("Operations API insert failed (401)");
      expect(msg).toContain("--admin-user");
      expect(msg).toContain("--admin-pass");
    } finally {
      f.restore();
    }
  });

  test("a 401 with a 'duplicate' body is the AUTH error, not 'already exists'; 1 call, no retry", async () => {
    const f = installFetch(
      () => new Response('{"error":"Login failed","note":"duplicate"}', { status: 401 }),
    );
    try {
      // messageOf throws if the call resolves — so reaching the catch IS the
      // proof it was not treated as the idempotent duplicate path.
      const msg = await messageOf(() => seedAgentViaOpsApi(19925, "smoke", "pubkey", "operator", "bad-pass"));
      expect(f.calls.length).toBe(1);
      expect(msg).toContain("Operations API insert failed (401)");
      expect(msg).toContain("Login failed");
      expect(msg).toContain("--admin-user");
      // NOT the success outcome wording.
      expect(msg).not.toContain("already exists");
    } finally {
      f.restore();
    }
  });

  test("a 401 whose BODY READ times out on the owned signal stays the AUTH error; 1 call, no retry", async () => {
    const f = installFetch((_call, _i, abort) => {
      // The status line arrived (401); the body read then stalls and the
      // attempt's own signal aborts — an owned body-read timeout on a NON-OK
      // response. Before the fix this was retried (regardless of res.ok), so
      // attempt 2 timed out too and the caller saw "timed out on both attempts"
      // instead of the real 401.
      abort();
      return { ok: false, status: 401, text: async () => { throw timeoutError(); } } as unknown as Response;
    });
    try {
      const msg = await messageOf(() => seedAgentViaOpsApi(19925, "smoke", "pubkey", "operator", "bad-pass"));
      expect(f.calls.length).toBe(1);
      expect(msg).toContain("Operations API insert failed (401)");
      expect(msg).toContain("--admin-user");
      expect(msg).not.toContain("timed out on both attempts");
    } finally {
      f.restore();
    }
  });

  test("a non-timeout HTTP failure is NOT retried and keeps the existing message; 1 call", async () => {
    const f = installFetch(() => new Response("boom", { status: 500 }));
    try {
      const msg = await messageOf(() => seedAgentViaOpsApi(19925, "smoke", "pubkey", "admin", "pw"));
      expect(f.calls.length).toBe(1);
      expect(msg).toContain("Operations API insert failed (500)");
      expect(msg).not.toContain("--admin-user");
    } finally {
      f.restore();
    }
  });

  test("a non-timeout network error is NOT retried; 1 call", async () => {
    const f = installFetch(() => {
      const e: any = new Error("fetch failed");
      e.name = "TypeError";
      throw e;
    });
    try {
      const msg = await messageOf(() => seedAgentViaOpsApi(19925, "smoke", "pubkey", "admin", "pw"));
      expect(f.calls.length).toBe(1);
      expect(msg).toBe("fetch failed");
    } finally {
      f.restore();
    }
  });

  // flair#1790 review S1: a TimeoutError whose attempt signal is NOT aborted is
  // a FOREIGN abort, not ours — it must not be retried.
  test("a TimeoutError with our signal NOT aborted (a foreign abort) is NOT retried; 1 call", async () => {
    const f = installFetch(() => { throw timeoutError(); }); // deliberately no abort()
    try {
      const msg = await messageOf(() => seedAgentViaOpsApi(19925, "smoke", "pubkey", "admin", "pw"));
      expect(f.calls.length).toBe(1);
      expect(msg).toBe("The operation was aborted due to timeout");
    } finally {
      f.restore();
    }
  });
});

describe("flair#1790 — the same wrap on the federation-instance seed", () => {
  test("retries once on the owned timeout, with Federation Instance wording; 2 calls", async () => {
    const f = installFetch((_call, i, abort) => {
      if (i === 0) { abort(); throw timeoutError(); }
      return new Response("", { status: 200 });
    });
    const c = captureConsole();
    try {
      await seedFederationInstanceViaOpsApi(19925, "inst-1", "pk", "hub", "admin", "pw");
      expect(f.calls.length).toBe(2);
      expect(c.warn[0]).toContain("Federation Instance seed attempt 1 timed out after 10000 ms; retrying once.");
      expect(c.log[0]).toMatch(/^Federation Instance seed attempt 2 completed in \d+ ms \(inserted\); total \d+ ms\.$/);
    } finally {
      c.restore();
      f.restore();
    }
  });

  test("the retry goes through the caller's guarded fetch: a proxy setting that appears first stops it; 1 call", async () => {
    const env: Record<string, string> = {};
    resetCommandInstanceGuards({ io: provableLoopbackIo(), env });
    const guarded = commandInstanceGuard("--admin-pass", { httpUrl: "http://127.0.0.1:19926", opsUrl: "http://127.0.0.1:19925" });
    const f = installFetch((_call, _i, abort) => { env.HTTP_PROXY = "http://proxy.invalid"; abort(); throw timeoutError(); });
    const c = captureConsole();
    try {
      const err = await seedFederationInstanceViaOpsApi(19925, "inst-1", "pk", "hub", "admin", "pw", guarded as typeof fetch).then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(InstanceGuardRefusal);
      expect(c.warn[0]).toContain("retrying once");
      expect(f.calls.length).toBe(1);
    } finally {
      c.restore();
      f.restore();
      resetCommandInstanceGuards();
    }
  });

  test("both attempts time out → names flair.Instance and the federation instance; 2 calls", async () => {
    const f = installFetch((_call, _i, abort) => { abort(); throw timeoutError(); });
    try {
      const msg = await messageOf(() =>
        seedFederationInstanceViaOpsApi(19925, "inst-1", "pk", "hub", "admin", "pw"),
      );
      expect(f.calls.length).toBe(2);
      expect(msg).toContain(
        "Flair could not seed federation instance 'inst-1': Operations API insert into flair.Instance at",
      );
      expect(msg).toContain("timed out on both attempts (10000 ms per attempt)");
    } finally {
      f.restore();
    }
  });
});

// flair#2084: an insert Harper CONFIRMS (its inserted_hashes is exactly this
// id, its skipped_hashes is absent or empty, and it carries no error) needs no
// stored row. A duplicate or an unconfirmed success requires the stored-row
// read, which must answer exactly one row with this id and a kind that may
// act. The seed's fetch is injected, so each test records the operations it
// sent; nothing but the insert writes.
describe("flair#2084 — a duplicate or an unconfirmed insert success requires the stored row", () => {
  const id = "kind-seed-2084";
  function seedWith(insert: () => Response, read: () => Response): { ops: string[]; run: () => Promise<void> } {
    const ops: string[] = [];
    const fetchImpl = async (_url: string, init: RequestInit): Promise<Response> => {
      const op = String(JSON.parse(String(init.body)).operation);
      ops.push(op);
      return op === "insert" ? insert() : read();
    };
    return { ops, run: () => seedAgentViaOpsApi(19925, id, "pk", "admin", undefined, undefined, undefined, fetchImpl) };
  }
  const surfaceRow = () => Response.json([{ id, kind: "surface" }]);
  const refusal = `agent '${id}' already exists with a stored kind that may not act (surface_principal_dormant)`;

  test("ops-seed:reject-unconfirmed-insert", async () => {
    const s = seedWith(() => Response.json({ message: "inserted 1 of 1 records" }), surfaceRow);
    expect(await messageOf(s.run)).toContain(refusal);
    expect(s.ops).toEqual(["insert", "search_by_id"]);
  });

  test("ops-seed:reject-unreadable-success", async () => {
    const unreadable = () => new Response(new ReadableStream({ start(c) { c.error(new Error("connection reset")); } }), { status: 200 });
    const s = seedWith(unreadable, surfaceRow);
    expect(await messageOf(s.run)).toContain(refusal);
    expect(s.ops).toEqual(["insert", "search_by_id"]);
  });

  test("ops-seed:reject-ambiguous-stored-read", async () => {
    const s = seedWith(
      () => new Response('{"error":"duplicate"}', { status: 409 }),
      () => Response.json([{ id, kind: "agent" }, { id, kind: "surface" }]),
    );
    expect(await messageOf(s.run)).toContain(`agent '${id}' was not confirmed as inserted, and the stored-row read did not answer exactly one row for it`);
    expect(s.ops).toEqual(["insert", "search_by_id"]);
  });

  // A success whose result is not exactly this one id inserted, with no
  // skips and no error, is not a confirmation: a nested id, another inserted
  // id, a skip field that is null or not an array, a non-empty skip list
  // (another id, an object, a null, or an element whose string coercion
  // throws), or an extra inserted id. (An error next to an exact id is the
  // next case.)
  // Every response is run before the assertion, so a failure names each one
  // that resolved or threw something other than the stored-kind refusal.
  test("ops-seed:reject-malformed-confirmation", async () => {
    const bodies = [
      { inserted_hashes: [[id]], skipped_hashes: [] },
      { inserted_hashes: [id], skipped_hashes: id },
      { inserted_hashes: [id], skipped_hashes: [{ id }] },
      { inserted_hashes: [id], skipped_hashes: [null] },
      { inserted_hashes: [id, "other"], skipped_hashes: [] },
      { inserted_hashes: [id], skipped_hashes: [{ toString: null }] },
      { inserted_hashes: ["other"], skipped_hashes: [] },
      { inserted_hashes: [id], skipped_hashes: ["other"] },
      { inserted_hashes: [id], skipped_hashes: null },
    ];
    const outcomes: { body: string; message: string; ops: string[] }[] = [];
    for (const body of bodies) {
      const s = seedWith(() => Response.json(body), surfaceRow);
      const message = await s.run().then(() => "resolved", (err: Error) => err.message);
      outcomes.push({ body: JSON.stringify(body), message, ops: s.ops });
    }
    expect(outcomes).toEqual(bodies.map((body) => ({
      body: JSON.stringify(body),
      message: expect.stringContaining(refusal),
      ops: ["insert", "search_by_id"],
    })));
  });

  // A duplicate requires the stored-row read: HTTP 409 with any body, and
  // another unsuccessful status whose body carries a recognized duplicate
  // marker. (HTTP 401 takes precedence over a marker: the auth error case
  // above.) Each read here answers the existing surface row.
  const duplicateInserts = [
    { name: "HTTP 409 with an empty body", insert: () => new Response("", { status: 409 }) },
    { name: "HTTP 400 naming a duplicate", insert: () => new Response('{"error":"duplicate key value"}', { status: 400 }) },
    { name: "HTTP 500 saying the record already exists", insert: () => new Response('{"error":"record already exists"}', { status: 500 }) },
  ];
  for (const { name, insert } of duplicateInserts) {
    test(`ops-seed:duplicate-requires-stored-read (${name})`, async () => {
      const s = seedWith(insert, surfaceRow);
      expect(await messageOf(s.run)).toContain(refusal);
      expect(s.ops).toEqual(["insert", "search_by_id"]);
    });
  }

  test("ops-seed:reject-wrong-stored-id", async () => {
    const s = seedWith(
      () => new Response('{"error":"duplicate"}', { status: 409 }),
      () => Response.json([{ id: `${id}-other`, kind: "agent" }]),
    );
    expect(await messageOf(s.run)).toContain(`agent '${id}' was not confirmed as inserted, and the stored-row read did not answer exactly one row for it`);
    expect(s.ops).toEqual(["insert", "search_by_id"]);
  });

  // A failed stored-row read refuses, whatever its body says.
  test("ops-seed:reject-failed-stored-read", async () => {
    const s = seedWith(
      () => new Response('{"error":"duplicate"}', { status: 409 }),
      () => Response.json([{ id, kind: "agent" }], { status: 500 }),
    );
    expect(await messageOf(s.run)).toContain(`agent '${id}' was not confirmed as inserted, and reading its stored row failed (500)`);
    expect(s.ops).toEqual(["insert", "search_by_id"]);
  });

  // An exact inserted id with no skips is still not a confirmation when the
  // result carries an error: the stored row decides.
  test("ops-seed:reject-confirmation-with-error", async () => {
    const outcomes: { body: string; message: string; ops: string[] }[] = [];
    for (const body of [{ inserted_hashes: [id], skipped_hashes: [], error: "partial failure" }, { inserted_hashes: [id], error: "partial failure" }]) {
      const s = seedWith(() => Response.json(body), surfaceRow);
      const message = await s.run().then(() => "resolved", (err: Error) => err.message);
      outcomes.push({ body: JSON.stringify(body), message, ops: s.ops });
    }
    expect(outcomes.map((o) => o.ops)).toEqual([["insert", "search_by_id"], ["insert", "search_by_id"]]);
    expect(outcomes.map((o) => o.message)).toEqual([expect.stringContaining(refusal), expect.stringContaining(refusal)]);
  });

  // An absent skip list is no skip: the exact inserted id confirms the insert.
  test("ops-seed:accept-confirmation-without-skips", async () => {
    const s = seedWith(() => Response.json({ message: "inserted 1 of 1 records", inserted_hashes: [id] }), surfaceRow);
    await s.run();
    expect(s.ops).toEqual(["insert"]);
  });

  // A skipped insert whose one stored row is a human may act.
  test("ops-seed:accept-stored-human", async () => {
    const s = seedWith(
      () => Response.json({ message: "inserted 0 of 1 records", inserted_hashes: [], skipped_hashes: [id] }),
      () => Response.json([{ id, kind: "human" }]),
    );
    await s.run();
    expect(s.ops).toEqual(["insert", "search_by_id"]);
  });

  // A stored kind that is neither absent, agent nor human may not act: not
  // only a surface.
  for (const kind of [null, "service"]) {
    test(`ops-seed:reject-stored-invalid-kind (${JSON.stringify(kind)})`, async () => {
      const s = seedWith(
        () => Response.json({ message: "inserted 0 of 1 records", inserted_hashes: [], skipped_hashes: [id] }),
        () => Response.json([{ id, kind }]),
      );
      expect(await messageOf(s.run)).toBe(`agent '${id}' already exists with a stored kind that may not act (principal_policy_invalid), so the seed was refused.`);
      expect(s.ops).toEqual(["insert", "search_by_id"]);
    });
  }

  test("ops-seed:accept-confirmed-insert", async () => {
    const s = seedWith(() => Response.json({ message: "inserted 1 of 1 records", inserted_hashes: [id], skipped_hashes: [] }), surfaceRow);
    await s.run();
    expect(s.ops).toEqual(["insert"]);
  });
});

// flair#2084: an attempt that timed out, before any answer or while reading a
// success body, may have landed. A failure on the retry stays the error,
// keeping any HTTP status, but marks the registration unknown and names each
// attempt; a confirmed retry resolves. A single refused attempt is not unknown.
describe("flair#2084 — a failed retry leaves the Agent registration unknown", () => {
  const id = "retry-2084";
  const firsts = [
    { name: "timeout before headers", attempt: { answered: false, outcome: "timed out before an answer" },
      respond: (abort: () => void): Response => { abort(); throw timeoutError(); } },
    { name: "stalled 200 body", attempt: { answered: true, outcome: "returned HTTP 200, whose body did not arrive in time" },
      respond: (abort: () => void): Response => {
        abort();
        return { ok: true, status: 200, text: async () => { throw timeoutError(); } } as unknown as Response;
      } },
  ];
  const retries = [400, 401, 500].map((status) => ({
    name: `HTTP ${status}`, start: `Operations API insert failed (${status}): refused ${status}`,
    respond: (): Response => new Response(`refused ${status}`, { status }),
    attempt: { answered: true, outcome: `was refused with HTTP ${status}` },
  })).concat([{
    name: "lost transport", start: "fetch failed",
    respond: (): Response => { throw new TypeError("fetch failed"); },
    attempt: { answered: false, outcome: "failed before an answer" },
  }]);
  const failure = (err: unknown) => err as { message: string; insertOutcomeUnknown?: unknown; insertAttempts?: unknown };

  for (const first of firsts) {
    for (const retry of retries) {
      test(`ops-seed:retry-unresolved (${first.name}, then ${retry.name})`, async () => {
        const f = installFetch((_call, i, abort) => (i === 0 ? first.respond(abort) : retry.respond()));
        const c = captureConsole();
        try {
          const err = failure(await seedAgentViaOpsApi(19925, id, "pk", "admin").then(() => "resolved", (e: unknown) => e));
          expect(f.calls.length).toBe(2);
          expect(err.message).toStartWith(retry.start);
          expect(err.message).toEndWith(`\nAn earlier attempt ${first.attempt.outcome}, so that insert may have landed.`);
          expect(err.insertOutcomeUnknown).toBe(true);
          expect(err.insertAttempts).toEqual([first.attempt, retry.attempt]);
        } finally {
          c.restore();
          f.restore();
        }
      });
    }

    test(`ops-seed:retry-confirmed (${first.name}, then a confirmed insert)`, async () => {
      const f = installFetch((_call, i, abort) => (i === 0
        ? first.respond(abort)
        : Response.json({ inserted_hashes: [id], skipped_hashes: [] })));
      const c = captureConsole();
      try {
        await seedAgentViaOpsApi(19925, id, "pk", "admin");
        expect(f.calls.length).toBe(2);
      } finally {
        c.restore();
        f.restore();
      }
    });

    test(`ops-seed:retry-timed-out (${first.name}, then a timeout before headers)`, async () => {
      const f = installFetch((_call, i, abort) => (i === 0 ? first.respond(abort) : (abort(), Promise.reject(timeoutError()))));
      const c = captureConsole();
      try {
        const err = failure(await seedAgentViaOpsApi(19925, id, "pk", "admin").then(() => "resolved", (e: unknown) => e));
        expect(f.calls.length).toBe(2);
        expect(err.message).toContain("timed out on both attempts");
        expect(err.insertOutcomeUnknown).toBe(true);
        expect(err.insertAttempts).toEqual([first.attempt, { answered: false, outcome: "timed out before an answer" }]);
      } finally {
        c.restore();
        f.restore();
      }
    });
  }

  for (const status of [400, 500]) {
    test(`ops-seed:single-refusal-is-not-unknown (HTTP ${status})`, async () => {
      const f = installFetch(() => new Response(`refused ${status}`, { status }));
      try {
        const err = failure(await seedAgentViaOpsApi(19925, id, "pk", "admin").then(() => "resolved", (e: unknown) => e));
        expect(f.calls.length).toBe(1);
        expect(err.message).toBe(`Operations API insert failed (${status}): refused ${status}`);
        expect(err.insertOutcomeUnknown).toBeUndefined();
      } finally {
        f.restore();
      }
    });
  }
});
