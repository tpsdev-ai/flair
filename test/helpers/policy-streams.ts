/**
 * Stream connections for the current-policy stream cases, against a
 * PolicyFixture started with `mqttWebSocket: true`
 * (test/helpers/current-policy-fixture.ts):
 *
 *   - openMqtt: an MQTT 5 session over WebSocket on the fixture's HTTP port,
 *     with the caller's credential on the upgrade request (test/helpers/mqtt-client.ts);
 *   - openFeed: a server-sent events request with the caller's credential,
 *     keeping the whole wire body and each parsed event.
 *
 * An MQTT connection whose upgrade or CONNACK fails, or a feed request that
 * gets no response headers, throws StreamPrerequisiteError: a check that never
 * had a working connection observed nothing, and that is reported apart from a
 * policy check failure. openFeed returns any HTTP answer, including a refusal,
 * for the caller to check.
 */
import { randomUUID } from "node:crypto";
import { MqttClient } from "./mqtt-client";
import type { Caller, PolicyFixture } from "./current-policy-fixture";
import { assertOwnInstance } from "./own-harper-instance";

/** A stream check could not observe anything: no connection, no acknowledgement, or no delivery on its control path. */
export class StreamPrerequisiteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StreamPrerequisiteError";
  }
}

/** Open an MQTT session for `caller`; the CONNACK must be success. Close it when done. */
export async function openMqtt(f: PolicyFixture, caller: Caller, label: string): Promise<MqttClient> {
  if (!f.mqttWebSocket) throw new StreamPrerequisiteError("the fixture does not serve MQTT over WebSocket (start it with mqttWebSocket: true)");
  assertOwnInstance(f.harper);
  const url = `${f.harper.httpURL.replace(/^http/, "ws")}/`;
  const { client, opened } = await MqttClient.open(url, f.authorization(caller, "GET", "/"));
  if (!opened || client.protocol !== "mqtt") {
    await client.close();
    throw new StreamPrerequisiteError(`${label}: the MQTT-over-WebSocket upgrade was not accepted (opened ${opened}, protocol ${JSON.stringify(client.protocol)})`);
  }
  const ack = await client.connect({ clientId: `policy-${label}-${randomUUID()}` });
  if (ack.kind !== "answered" || ack.value !== 0) {
    await client.close();
    throw new StreamPrerequisiteError(`${label}: CONNACK ${JSON.stringify(ack)}`);
  }
  return client;
}

/** One server-sent event, parsed from its `data:` line(s). */
export interface FeedEvent {
  id: string;
  type: string;
  value: unknown;
}

export interface FeedConnection {
  /** The status and content type once the response headers arrive. */
  status: number;
  contentType: string | null;
  /** The whole body received so far. */
  text(): string;
  events(): FeedEvent[];
  /** The response body has ended (or the request failed). */
  ended(): boolean;
  /** The first event matching `pred`, waiting up to `ms`; undefined when none arrived. */
  waitFor(pred: (e: FeedEvent) => boolean, ms?: number): Promise<FeedEvent | undefined>;
  /** Wait until the body ends, up to `ms`. */
  waitEnded(ms?: number): Promise<boolean>;
  stop(): Promise<void>;
}

/** The events of the frames that a blank line has terminated; a trailing partial frame is not parsed. */
export function parseEvents(raw: string): FeedEvent[] {
  const out: FeedEvent[] = [];
  const frames = raw.split("\n\n");
  frames.pop(); // the text after the last blank line is an unterminated frame (or empty)
  for (const frame of frames) {
    const data = frame.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("\n");
    if (!data) continue;
    try {
      const obj = JSON.parse(data);
      if (obj && typeof obj === "object" && "id" in obj && "value" in obj) out.push({ id: String(obj.id), type: String(obj.type), value: obj.value });
    } catch {
      // a non-JSON frame is kept in text() only
    }
  }
  return out;
}

/**
 * Request `path` as server-sent events for `caller`. Harper sends the response
 * headers with the first event, so this waits up to `ms` for them; a request
 * that gets no headers in that time throws StreamPrerequisiteError.
 */
export async function openFeed(f: PolicyFixture, caller: Caller, path: string, ms = 15_000): Promise<FeedConnection> {
  assertOwnInstance(f.harper);
  const ctrl = new AbortController();
  const headers: Record<string, string> = { Accept: "text/event-stream" };
  const auth = f.authorization(caller, "GET", path);
  if (auth !== undefined) headers.Authorization = auth;
  let raw = "";
  let ended = false;
  let res: Response;
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    res = await fetch(`${f.harper.httpURL}${path}`, { headers, signal: ctrl.signal });
  } catch (err) {
    throw new StreamPrerequisiteError(`GET ${path} as server-sent events: no response headers within ${ms} ms (${(err as Error).name})`);
  } finally {
    clearTimeout(timer);
  }
  const pump = (async () => {
    try {
      if (!res.body) return;
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        raw += dec.decode(value, { stream: true });
      }
    } catch {
      // aborted by stop()
    } finally {
      ended = true;
    }
  })();
  const conn: FeedConnection = {
    status: res.status,
    contentType: res.headers.get("content-type"),
    text: () => raw,
    events: () => parseEvents(raw),
    ended: () => ended,
    waitFor: async (pred, wait = 15_000) => {
      const deadline = Date.now() + wait;
      for (;;) {
        const hit = parseEvents(raw).find(pred);
        if (hit || ended || Date.now() >= deadline) return hit;
        await new Promise((r) => setTimeout(r, 50));
      }
    },
    waitEnded: async (wait = 5_000) => {
      const deadline = Date.now() + wait;
      while (!ended && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      return ended;
    },
    stop: async () => {
      ctrl.abort();
      await Promise.race([pump, new Promise((r) => setTimeout(r, 2_000))]);
    },
  };
  return conn;
}
