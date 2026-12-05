/**
 * Requests for the current-policy MCP and A2A checks:
 *   - mcpCall: one JSON-RPC POST to /mcp with a bearer token, keeping the whole
 *     body and the WWW-Authenticate header;
 *   - openRpc: one JSON-RPC POST to an A2A route with the caller's credential
 *     and an Accept header, reading the body as it arrives (a JSON answer or
 *     server-sent events) for a bounded time;
 *   - catchupReads: the catch-up reads recorded by the read probe a composed
 *     component carries (test/fixtures/catchup-read-probe-2688/probe.js).
 *
 * A request that gets no response headers throws StreamPrerequisiteError: a
 * check that never had an answer observed nothing.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Caller, PolicyFixture } from "./current-policy-fixture";
import { assertOwnInstance } from "./own-harper-instance";
import { StreamPrerequisiteError } from "./policy-streams";
import { CATCHUP_READ_PROBE } from "./component-with-replay-probe";

export interface McpAnswer {
  status: number;
  /** The whole wire body. */
  text: string;
  /** The WWW-Authenticate header, or null. */
  challenge: string | null;
}

let mcpSeq = 0;

/** POST /mcp: tools/call of `tool` with `args`, authorized by `token`. */
export async function mcpCall(f: PolicyFixture, token: string, tool: string, args: Record<string, unknown>): Promise<McpAnswer & { rpcId: number }> {
  assertOwnInstance(f.harper);
  const rpcId = ++mcpSeq;
  let res: Response;
  try {
    res = await fetch(`${f.harper.httpURL}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method: "tools/call", params: { name: tool, arguments: args } }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    throw new StreamPrerequisiteError(`POST /mcp tools/call ${tool}: no answer (${(err as Error).name})`);
  }
  return { rpcId, status: res.status, text: await res.text(), challenge: res.headers.get("www-authenticate") };
}

/** One server-sent events frame: its `event:` name, its `data:` (parsed when JSON), or a comment. */
export interface RpcFrame {
  event: string | null;
  data: unknown;
  comment: string | null;
}

export interface RpcConnection {
  rpcId: number;
  status: number;
  contentType: string | null;
  /** The whole body received so far. */
  text(): string;
  /** The body as server-sent events frames (complete frames only). */
  frames(): RpcFrame[];
  /** The server ended the response body; false after an abort, a time bound or a read failure. */
  ended(): boolean;
  /** The body is still being read: it has not ended, failed, been aborted or hit the time bound. */
  open(): boolean;
  /** The first frame matching `pred`, waiting up to `ms`; undefined when none arrived. */
  waitFor(pred: (fr: RpcFrame) => boolean, ms?: number): Promise<RpcFrame | undefined>;
  /** Wait until the body stops being read, up to `ms`; true only when the server ended it. */
  waitEnded(ms?: number): Promise<boolean>;
  /** Close the request (the client disconnects) and wait for the reader to finish. */
  stop(): Promise<void>;
}

export function parseFrames(raw: string): RpcFrame[] {
  const out: RpcFrame[] = [];
  const blocks = raw.split("\n\n");
  blocks.pop(); // the last block is incomplete (or empty after a final separator)
  for (const block of blocks) {
    if (!block) continue;
    const lines = block.split("\n");
    const comment = lines.filter((l) => l.startsWith(":")).map((l) => l.slice(1).trim()).join("\n") || null;
    const event = lines.find((l) => l.startsWith("event: "))?.slice(7) ?? null;
    const dataText = lines.filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("\n");
    let data: unknown = null;
    if (dataText) {
      try {
        data = JSON.parse(dataText);
      } catch {
        data = dataText;
      }
    }
    out.push({ event, data, comment });
  }
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let rpcSeq = 0;

/**
 * POST a JSON-RPC request to `path` as `caller` with `accept`, reading the body
 * for at most `ms` (the request is then closed).
 */
export async function openRpc(
  f: PolicyFixture,
  caller: Caller,
  path: string,
  method: string,
  params: Record<string, unknown>,
  accept: "application/json" | "text/event-stream",
  ms = 30_000,
): Promise<RpcConnection> {
  assertOwnInstance(f.harper);
  const rpcId = ++rpcSeq + 1000;
  const ctrl = new AbortController();
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: accept };
  const auth = f.authorization(caller, "POST", path);
  if (auth !== undefined) headers.Authorization = auth;
  let raw = "";
  let ended = false;
  let settled = false;
  let res: Response;
  const headerTimer = setTimeout(() => ctrl.abort(), 15_000);
  try {
    res = await fetch(`${f.harper.httpURL}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method, params }),
      signal: ctrl.signal,
    });
  } catch (err) {
    throw new StreamPrerequisiteError(`POST ${path} ${method}: no response headers within 15000 ms (${(err as Error).name})`);
  } finally {
    clearTimeout(headerTimer);
  }
  const bodyTimer = setTimeout(() => ctrl.abort(), ms);
  const pump = (async () => {
    try {
      if (!res.body) return;
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) {
          ended = true;
          break;
        }
        raw += dec.decode(value, { stream: true });
      }
    } catch {
      // closed by stop(), the time bound or a read failure: not a server end
    } finally {
      settled = true;
      clearTimeout(bodyTimer);
    }
  })();
  const conn: RpcConnection = {
    rpcId,
    status: res.status,
    contentType: res.headers.get("content-type"),
    text: () => raw,
    frames: () => parseFrames(raw),
    ended: () => ended,
    open: () => !settled,
    async waitFor(pred, waitMs = 15_000) {
      const deadline = Date.now() + waitMs;
      for (;;) {
        const hit = parseFrames(raw).find(pred);
        if (hit || Date.now() >= deadline) return hit;
        await sleep(50);
      }
    },
    async waitEnded(waitMs = 15_000) {
      const deadline = Date.now() + waitMs;
      while (!settled && Date.now() < deadline) await sleep(25);
      return ended;
    },
    async stop() {
      ctrl.abort();
      await Promise.race([pump, sleep(5_000)]);
    },
  };
  return conn;
}

/** One catch-up read the probe recorded. */
export interface CatchupRead {
  participantId: string | null;
  tpsAgent: string | null;
  tpsAgentIsAdmin: boolean;
  http: boolean;
  at: number;
}

/** Every catch-up read the probe has recorded (none when it has recorded nothing). */
export function catchupReads(f: PolicyFixture): CatchupRead[] {
  const file = join(f.harper.installDir, CATCHUP_READ_PROBE.out, "reads.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

/** Wait until the probe has recorded `count` reads matching `pred`, up to `ms`; the matching reads. */
export async function waitForReads(f: PolicyFixture, pred: (r: CatchupRead) => boolean, count: number, ms = 15_000): Promise<CatchupRead[]> {
  const deadline = Date.now() + ms;
  for (;;) {
    const hits = catchupReads(f).filter(pred);
    if (hits.length >= count) return hits;
    if (Date.now() >= deadline) {
      throw new StreamPrerequisiteError(`the catch-up read probe recorded ${hits.length} of ${count} expected reads within ${ms} ms`);
    }
    await sleep(100);
  }
}
