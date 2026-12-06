/**
 * Requests for the current-policy MCP and A2A checks:
 *   - mcpCall: one JSON-RPC POST to /mcp with a bearer token, keeping the whole
 *     body and the WWW-Authenticate header;
 *   - openRpc: one JSON-RPC POST to an A2A route with the caller's credential
 *     and an Accept header, reading the body as it arrives (a JSON answer or
 *     server-sent events) for a bounded time;
 *   - catchupReads: the catch-up reads recorded by the read probe a composed
 *     component carries (test/fixtures/catchup-read-probe-2688/probe.js);
 *   - openStdio: the built stdio MCP adapter (packages/flair-mcp/dist) run as
 *     one fixture principal against the fixture's Harper, for tools/call.
 *
 * A request that gets no response headers throws StreamPrerequisiteError: a
 * check that never had an answer observed nothing.
 */
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Caller, PolicyFixture, Principal } from "./current-policy-fixture";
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

/** The stdio adapter package; its dist/ is built before the integration lane runs. */
const STDIO_PACKAGE_DIR = fileURLToPath(new URL("../../packages/flair-mcp", import.meta.url));

/** A stdio tools/call answer: its text blocks joined, and whether it is an error result. */
export interface StdioAnswer {
  isError: boolean;
  text: string;
  /** The whole JSON-RPC message. */
  raw: string;
}

export interface StdioSession {
  call(tool: string, args: Record<string, unknown>): Promise<StdioAnswer>;
  /** Sends SIGTERM to the adapter and removes its scratch home. */
  close(): void;
}

/**
 * Start the stdio MCP adapter as `agent` against the fixture's Harper (a
 * scratch HOME holding the agent's signing key) and initialize the session.
 * `adapterEntry` replaces the built adapter entry a test runs. A request
 * without an answer in 30 s throws StreamPrerequisiteError, as does a request
 * pending or made after the adapter process emits an error.
 */
export async function openStdio(f: PolicyFixture, agent: Principal, adapterEntry?: string): Promise<StdioSession> {
  assertOwnInstance(f.harper);
  const entry = adapterEntry ?? join(STDIO_PACKAGE_DIR, "dist", "index.js");
  if (!existsSync(entry)) throw new StreamPrerequisiteError(`the stdio adapter is not built (${entry} is missing; run bun run build in packages/flair-mcp)`);
  const home = mkdtempSync(join(tmpdir(), "flair-policy-stdio-"));
  const keyPath = join(home, `${agent.id}.key`);
  writeFileSync(keyPath, Buffer.from(agent.secretKey.slice(0, 32)));
  chmodSync(keyPath, 0o600);
  const child = spawn("node", [entry], {
    cwd: STDIO_PACKAGE_DIR,
    env: { PATH: process.env.PATH ?? "", HOME: home, FLAIR_URL: f.harper.httpURL, FLAIR_AGENT_ID: agent.id, FLAIR_KEY_PATH: keyPath, FLAIR_MCP_PARENT_POLL_MS: "30000" },
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 120_000,
  });
  let childError: string | undefined;
  const failures = new Map<number, (message: string) => void>();
  child.on("error", (err: Error) => {
    // A spawn failure surfaces here; pending requests reject now.
    const message = err?.message ?? String(err);
    childError = message;
    for (const fail of [...failures.values()]) fail(message);
  });
  let stdinError = "";
  child.stdin.on("error", (err: Error) => {
    // A write to a closed adapter stdin surfaces here; the pending request still
    // rejects through its timer, with this recorded for the message.
    stdinError = err?.message ?? String(err);
  });
  const close = () => {
    child.kill("SIGTERM");
    rmSync(home, { recursive: true, force: true });
  };
  let buf = "";
  let stderr = "";
  let seq = 0;
  const waiting = new Map<number, (msg: any, raw: string) => void>();
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (c: string) => {
    if (stderr.length < 20_000) stderr += c;
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buf += chunk;
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      const cb = typeof msg?.id === "number" ? waiting.get(msg.id) : undefined;
      if (cb) {
        waiting.delete(msg.id);
        cb(msg, line);
      }
    }
  });
  const request = (method: string, params: unknown) => new Promise<{ msg: any; raw: string }>((resolve, reject) => {
    const processFailure = (message: string) => new StreamPrerequisiteError(`stdio ${method}: adapter process error: ${message}`);
    if (childError !== undefined) return reject(processFailure(childError));
    const id = ++seq;
    const t = setTimeout(() => {
      waiting.delete(id);
      failures.delete(id);
      reject(new StreamPrerequisiteError(`stdio ${method}: no answer in 30000 ms; stderr: ${stderr.slice(-400)}${stdinError ? `; stdin: ${stdinError}` : ""}`));
    }, 30_000);
    failures.set(id, (message) => {
      clearTimeout(t);
      waiting.delete(id);
      failures.delete(id);
      reject(processFailure(message));
    });
    waiting.set(id, (msg, raw) => {
      clearTimeout(t);
      failures.delete(id);
      resolve({ msg, raw });
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  try {
    const init = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "current-policy", version: "1" } });
    if (!init.msg?.result) throw new StreamPrerequisiteError(`stdio initialize answered ${init.raw.slice(0, 300)}; stderr: ${stderr.slice(-400)}`);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  } catch (err) {
    close();
    throw err;
  }
  return {
    async call(tool, args) {
      const { msg, raw } = await request("tools/call", { name: tool, arguments: args });
      if (msg?.error) return { isError: true, text: `${msg.error.code} ${msg.error.message ?? ""}`, raw };
      const parts = Array.isArray(msg?.result?.content) ? msg.result.content : [];
      return { isError: msg?.result?.isError === true, text: parts.map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("\n"), raw };
    },
    close,
  };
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
