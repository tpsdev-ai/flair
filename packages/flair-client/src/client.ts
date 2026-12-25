/**
 * Flair client — lightweight, zero-dep HTTP client for Flair.
 *
 * Usage:
 *   const flair = new FlairClient({ agentId: 'my-agent' })
 *   await flair.memory.write('learned something')
 *   const results = await flair.memory.search('that thing')
 *   const ctx = await flair.bootstrap({ maxTokens: 4000 })
 */

import type { KeyObject } from "node:crypto";
import { createHash, createPrivateKey } from "node:crypto";
import { inspectKeyLookup, loadPrivateKeyBounded, signRequest, type KeyLookupState } from "./auth.js";
import { invalidAgentIdMessage, isValidAgentId } from "./agent-id-rule.js";
import { MEMORY_AUTHORITY_FIELDS } from "./authority-fields.js";
import { readEnvOrUnset } from "./env-guard.js";
import { FLAIR_CLIENT_VERSION_HEADER, flairClientVersionToken } from "./version.js";
import type {
  FlairClientConfig,
  Memory,
  MemoryType,
  Durability,
  Visibility,
  HostSource,
  SoulEntry,
  SearchResult,
  BootstrapResult,
  Relationship,
  TeamDirectoryResult,
} from "./types.js";

const DEFAULT_URL = "http://localhost:19926";
const DEFAULT_TIMEOUT = 30_000;

/**
 * True when `hostname` (as WHATWG URL reports it) is a loopback host —
 * `localhost`, any `127.0.0.0/8` address, or IPv6 `::1` (reported as `[::1]`
 * by `new URL().hostname`). Compared exactly, brackets included.
 */
function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === "localhost") return true;
  if (h === "[::1]" || h === "::1") return true; // IPv6 loopback
  if (/^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(h)) return true; // 127.0.0.0/8
  return false;
}

/**
 * flair#1951 — refuse to SEND admin Basic credentials over plain `http://` to a
 * non-loopback host. Credentials in an Authorization header on such a URL are
 * readable by anyone on the path. Called BEFORE any request is made. Signed
 * (Ed25519) requests and https are unaffected; loopback http is unaffected.
 * The message names the actor, the state and the remedy, and NEVER includes the
 * credentials.
 */
function assertBasicAuthTransportAllowed(target: string, base: string): void {
  // Checks the FINAL URL the request will go to, and fails closed when it or
  // the base cannot be parsed or when they name different hosts.
  let parsed: URL;
  let baseParsed: URL;
  try {
    parsed = new URL(target);
    baseParsed = new URL(base);
  } catch {
    throw new Error(
      "flair-client: refusing to send admin Basic credentials: the request URL could not be parsed; " +
        "check FLAIR_URL, or use an Ed25519 key for this agent",
    );
  }
  if (parsed.host !== baseParsed.host) {
    throw new Error(
      `flair-client: refusing to send admin Basic credentials to ${parsed.host}: it is not FLAIR_URL's host ` +
        `(${baseParsed.host}); check FLAIR_URL, or use an Ed25519 key for this agent`,
    );
  }
  if (parsed.protocol !== "http:") return; // https (and anything else) unaffected
  if (isLoopbackHostname(parsed.hostname)) return; // loopback http unaffected
  throw new Error(
    `flair-client: refusing to send admin Basic credentials over plain http to ${parsed.hostname}; ` +
      `use an https:// FLAIR_URL, or an Ed25519 key for this agent`,
  );
}

/**
 * Combine two abort signals, safe on the OLDEST Node this package allows.
 *
 * `AbortSignal.any` landed in Node 20.3, but `engines.node` floors this package
 * at 18, so a caller passing `opts.signal` on Node 18 / 20.0–20.2 would throw
 * `TypeError: AbortSignal.any is not a function` BEFORE the fetch. Use it when
 * present, else link the two signals by hand — honouring an already-aborted
 * input and forwarding the abort reason.
 */
/**
 * Read a fetch response body, refusing to buffer more than `maxBytes`.
 * Opt-in (flair#2067): only callers that pass `maxResponseBytes` take this
 * path; everyone else keeps `res.text()`. A body that exceeds the cap throws
 * after cancelling the stream, so the caller sees an error rather than a
 * truncated parse.
 */
async function readBodyCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let total = 0;
  let out = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`flair-client: response body exceeds ${maxBytes} bytes`);
      }
      out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
  } finally {
    reader.releaseLock?.();
  }
  return out;
}

function anySignal(a: AbortSignal, b: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const any = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (typeof any === "function") return { signal: any.call(AbortSignal, [a, b]), cleanup: () => {} };
  const linked = new AbortController();
  if (a.aborted || b.aborted) {
    linked.abort(a.aborted ? a.reason : b.reason);
    return { signal: linked.signal, cleanup: () => {} };
  }
  const onA = () => {
    linked.abort(a.reason);
    b.removeEventListener("abort", onB); // either input aborting removes BOTH
  };
  const onB = () => {
    linked.abort(b.reason);
    a.removeEventListener("abort", onA);
  };
  a.addEventListener("abort", onA, { once: true });
  b.addEventListener("abort", onB, { once: true });
  // The caller's signal is long-lived; the caller MUST remove BOTH listeners
  // when the request settles, or a listener leaks per request (flair#1884 r3).
  return {
    signal: linked.signal,
    cleanup: () => {
      a.removeEventListener("abort", onA);
      b.removeEventListener("abort", onB);
    },
  };
}

/**
 * How an in-place memory update goes to a server: a `patch` of the fields the
 * caller named; a `put` of the row it read without that row's visibility (an
 * ordinary memory that supersedes another keeps it); or a `put-whole` of the
 * row it read.
 */
type InPlaceUpdate = "patch" | "put" | "put-whole";

/**
 * Read it from the body of the server's `GET /Health` (flair#3524). A server
 * keeps the stored visibility of a PUT that names none since v0.57.0 (commit
 * 1b94aa6e). A version that is not a release number counts as unknown.
 */
function inPlaceUpdateOf(health: unknown): InPlaceUpdate {
  const { capabilities, version } = (health ?? {}) as { capabilities?: unknown; version?: unknown };
  if (Array.isArray(capabilities) && capabilities.includes("memory-patch-content-safety")) return "patch";
  const release = typeof version === "string" ? /^(\d+)\.(\d+)\.\d+$/.exec(version) : null;
  return release && (Number(release[1]) > 0 || Number(release[2]) >= 57) ? "put" : "put-whole";
}

export class FlairClient {
  readonly url: string;
  readonly agentId: string;
  readonly memory: MemoryApi;
  readonly relationship: RelationshipApi;
  readonly soul: SoulApi;
  /** Team directory (flair#2141 S3a) — the same resolver as the `/mcp`
   *  `team_directory` tool and `GET /TeamDirectory`. */
  readonly teamDirectory: TeamDirectoryApi;
  /** flair#718 authorship-provenance — see FlairClientConfig.claimedClient's
   *  doc (types.ts). `undefined` when neither config nor FLAIR_CLIENT is set;
   *  MemoryApi reads this to (optionally) stamp memory write payloads. */
  readonly claimedClient: string | undefined;

  private privateKey: KeyObject | null = null;
  private keyPath: string | undefined;
  private rawPrivateKey: string | KeyObject | undefined;
  /** Last file-key lookup — attached to 401/403 so the error can name paths (flair#1271). */
  private lastKeyLookup: KeyLookupState | undefined;
  private timeoutMs: number;
  private basicAuth: string | null = null;
  private authMode: "auto" | "basic";
  /**
   * flair#1944 round 10 — set by `loadSigningKey()`. While true, EVERY request
   * this client makes MUST be signed with the loaded Ed25519 key: the client
   * never falls back to admin Basic (nor sends unsigned) for any path. A live
   * wake cycle turns it on at the start so its catchup read, receipt operations
   * and ack sign as the agent's own identity, even if the key file
   * later vanishes (the loaded key is cached).
   */
  private signingKeyRequired = false;
  /** See {@link FlairClient.inPlaceUpdate}. */
  private inPlaceUpdateAnswer: Promise<InPlaceUpdate> | undefined;

  constructor(config: FlairClientConfig) {
    // Every env fallback below goes through readEnvOrUnset (flair#1254): a
    // wholesale unsubstituted `${...}` interpolation literal — the shape an
    // MCP-host config template leaves behind when it fails to substitute —
    // reads as UNSET, so the existing defaults apply instead of the literal
    // winning the `??`/`||` chain and poisoning the connection.
    this.url = (config.url ?? readEnvOrUnset("FLAIR_URL") ?? DEFAULT_URL).replace(/\/$/, "");
    this.agentId = config.agentId === undefined ? readEnvOrUnset("FLAIR_AGENT_ID") || "" : config.agentId;
    this.authMode = config.authMode ?? "auto";
    this.keyPath = config.keyPath;
    if (config.privateKey !== undefined) {
      this.rawPrivateKey = config.privateKey;
    }
    this.claimedClient = config.claimedClient || readEnvOrUnset("FLAIR_CLIENT") || undefined;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT;
    // Basic auth fallback for standalone deployments without Ed25519 keys
    const adminUser = config.adminUser ?? readEnvOrUnset("FLAIR_ADMIN_USER");
    const adminPass = config.adminPassword ?? readEnvOrUnset("FLAIR_ADMIN_PASSWORD");
    if (adminUser && adminPass) {
      this.basicAuth = `Basic ${Buffer.from(`${adminUser}:${adminPass}`).toString("base64")}`;
    }
    this.memory = new MemoryApi(this);
    this.relationship = new RelationshipApi(this);
    this.soul = new SoulApi(this);
    this.teamDirectory = new TeamDirectoryApi(this);
  }

  private async resolveKey(): Promise<KeyObject | null> {
    if (this.authMode === "basic") return null;
    // Cache a FOUND key only. A miss must be retried on the next request —
    // flair#1271: `flair agent add` can write ~/.flair/keys/<id>.key after
    // this client was constructed (or after an earlier probe), and a cached
    // null left flair-mcp 401ing until FLAIR_KEY_PATH was set by hand.
    if (this.privateKey) return this.privateKey;
    // In-memory key takes priority over file-based resolution.
    if (this.rawPrivateKey) {
      if (typeof this.rawPrivateKey === "string") {
        this.privateKey = createPrivateKey(this.rawPrivateKey);
      } else {
        this.privateKey = this.rawPrivateKey;
      }
      this.lastKeyLookup = {
        agentId: this.agentId,
        home: "",
        candidates: [],
        resolvedPath: "(in-memory)",
        signed: true,
        authMethod: "ed25519",
      };
      return this.privateKey;
    }
    // inspectKeyLookup calls os.homedir() at this moment — not a module-load
    // snapshot, not cwd (flair#1271).
    const lookup = inspectKeyLookup(this.agentId, this.keyPath);
    if (lookup.resolvedPath) {
      // Key file exists — failure to parse is a hard error.
      // Silent fallback to unauthenticated would be a security risk. The cap
      // bounds the bytes read, and the read is asynchronous so a caller's own
      // deadline can fire while it is pending (flair#2086).
      this.privateKey = await loadPrivateKeyBounded(lookup.resolvedPath);
    }
    this.lastKeyLookup = {
      ...lookup,
      signed: this.privateKey != null,
      authMethod: this.privateKey ? "ed25519" : "none",
    };
    return this.privateKey;
  }

  /**
   * Existence-only pre-check; does not load or validate a key.
   * Returns false in Basic mode or when no in-memory key or key file is found.
   * Use `loadSigningKey()` to validate and cache an Ed25519 key and require signing.
   */
  hasSigningKey(): boolean {
    if (this.authMode === "basic") return false;
    if (this.privateKey || this.rawPrivateKey) return true;
    return inspectKeyLookup(this.agentId, this.keyPath).resolvedPath !== null;
  }

  /**
   * Resolve, validate and cache a private Ed25519 key, then require signed requests.
   * Removing or replacing its file after loading does not replace the cached key.
   * Throws MissingSigningKeyError for Basic mode, no resolved key or a load error
   * (lookup detail and the underlying error), or a public, secret or non-Ed25519 key (key type,
   * without its file path). Returns the loaded key.
   */
  async loadSigningKey(): Promise<KeyObject> {
    if (this.authMode === "basic") {
      throw new MissingSigningKeyError(this.agentId, "this client is in authMode \"basic\", which never signs");
    }
    let key: KeyObject | null;
    try {
      key = await this.resolveKey();
    } catch (err) {
      // Wrap key resolution/load errors in the signing-requirement error.
      throw new MissingSigningKeyError(
        this.agentId,
        `the key at ${describeKeyLookup(this.lastKeyLookup)} could not be loaded: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!key) {
      throw new MissingSigningKeyError(this.agentId, describeKeyLookup(this.lastKeyLookup));
    }
    if (key.type !== "private") {
      throw new MissingSigningKeyError(
        this.agentId,
        `the key resolved for this agent is ${key.type}, not a private signing key`,
      );
    }
    if (key.asymmetricKeyType !== "ed25519") {
      throw new MissingSigningKeyError(
        this.agentId,
        `the key resolved for this agent is ${key.asymmetricKeyType ?? "an unknown type"}, not Ed25519`,
      );
    }
    // Only NOW, with a key loaded into memory, does the client lock to signed-
    // only. From here EVERY request signs with this key; nothing falls back.
    this.signingKeyRequired = true;
    return key;
  }

  /** flair#1944 round 10 — true once `loadSigningKey()` has loaded a key and locked this client to signed-only requests. */
  get signingRequired(): boolean {
    return this.signingKeyRequired;
  }

  /**
   * flair#1987 — the FINAL request URL: `path` joined onto the base URL's OWN
   * path with exactly one slash between them (whether or not the base ends in
   * "/"). Parsed with `new URL` so the path sent is the path the base names.
   *
   * A base URL whose serialized form carries a query string or fragment is
   * refused BEFORE any request: even a bare trailing "?" or "#" changes
   * relative URL resolution and can discard the base's path. An ordinary base
   * (an origin with no path) addresses exactly the URLs it did before.
   */
  private requestUrl(path: string): URL {
    let base: URL;
    try {
      base = new URL(this.url);
    } catch {
      throw new Error(`flair-client: cannot parse the base URL "${this.url}"`);
    }
    // A bare trailing "?" or "#" reports no search/hash but still changes how
    // the route is joined and can discard the base's path, so refuse ANY query
    // or fragment delimiter.
    if (base.href.includes("?") || base.href.includes("#")) {
      throw new Error(
        `flair-client: refusing base URL "${this.url}": a base URL must not carry a query string or fragment.`,
      );
    }
    return new URL(path.replace(/^\/+/, ""), `${base.href.replace(/\/+$/, "")}/`);
  }

  /**
   * Make an authenticated request to Flair.
   *
   * `opts.signal` is an optional caller-owned abort signal (e.g. a plugin's
   * per-run AbortController). It is combined with this client's per-request
   * timeout so EITHER can cancel the underlying fetch. The timeout already
   * exists per request; the caller signal is what lets an in-flight write be
   * aborted when the work that requested it is cancelled.
   */
  async request<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    opts: { signal?: AbortSignal; maxResponseBytes?: number; requireSigningKey?: boolean } = {},
  ): Promise<T> {
    if (opts.maxResponseBytes !== undefined && (!Number.isFinite(opts.maxResponseBytes) || opts.maxResponseBytes <= 0)) {
      throw new RangeError("flair-client: invalid maxResponseBytes; expected a finite positive number");
    }
    if (!path.startsWith("/")) {
      throw new Error('flair-client: a request path must start with "/"');
    }
    // flair#1987: build the FINAL request URL once, joined onto the base URL's
    // OWN path, and sign exactly the path that URL carries. Signing the route
    // alone would cover "/Memory/<id>" while a deployment served under a path
    // sent "/<prefix>/Memory/<id>" — the server then refuses the signature
    // (it verifies over pathname+query, see resources/agent-auth.ts).
    const url = this.requestUrl(path);
    const target = url.toString();
    const signedPath = `${url.pathname}${url.search}`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      // flair#1383: the server refuses clients older than 0.18.0 on write paths.
      // Current clients declare themselves so a future minimum can be
      // enforced without fingerprinting. Pre-0.18.0 clients never sent this.
      [FLAIR_CLIENT_VERSION_HEADER]: flairClientVersionToken(),
    };
    const key = await this.resolveKey();
    if (key) {
      headers["Authorization"] = signRequest(this.agentId, key, method, signedPath);
    } else if (opts.requireSigningKey || this.signingKeyRequired) {
      // flair#1944 round 5/10 — a request that MUST be signed refuses to fall back
      // to admin Basic when no key resolves. It is required either per request
      // (`opts.requireSigningKey`) or for EVERY request once the client is locked
      // (`this.signingKeyRequired`, set by `loadSigningKey()` at the start of a
      // live wake cycle). A key that has ALREADY loaded is CACHED (see resolveKey)
      // and still signs, so removing the key file after it was read cannot cause a
      // Basic fallback; the refusal happens ONLY when no key resolves at send
      // time. Resolving HERE, at send time (not at construction), means a key
      // written after this client was built is still picked up, and a
      // still-unresolvable key fails CLOSED rather than silently changing the
      // writer identity the server would stamp (the Basic username in place of
      // the agent's).
      throw new MissingSigningKeyError(this.agentId, describeKeyLookup(this.lastKeyLookup));
    } else if (this.basicAuth) {
      // flair#1951: never send admin Basic credentials over plain http to a
      // non-loopback host. Refuse BEFORE any request is made.
      assertBasicAuthTransportAllowed(target, this.url);
      headers["Authorization"] = this.basicAuth;
      // Basic-only snapshot — do not spread a prior inspectKeyLookup result.
      // A 401 here is about admin credentials, not key-file paths (review on #1390).
      this.lastKeyLookup = {
        agentId: this.agentId,
        home: "",
        candidates: [],
        resolvedPath: null,
        signed: false,
        authMethod: "basic",
      };
    }
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const combined = opts.signal
      ? anySignal(timeoutSignal, opts.signal)
      : { signal: timeoutSignal, cleanup: () => {} };
    try {
      const res = await fetch(target, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: combined.signal,
      });
      const text = opts.maxResponseBytes !== undefined
        ? await readBodyCapped(res, opts.maxResponseBytes)
        : await res.text().catch((err: unknown) => {
          if (res.ok) throw err;
          return "";
        });
      if (!res.ok) {
        throw new FlairError(method, path, res.status, text.slice(0, 500), this.lastKeyLookup);
      }
      return text ? JSON.parse(text) : ({} as T);
    } catch (err) {
      // No answer: another build may be serving when the next request is made.
      if (!(err instanceof FlairError)) this.inPlaceUpdateAnswer = undefined;
      throw err;
    } finally {
      // Remove any listeners on the caller's long-lived signal on EVERY path —
      // success, timeout, response error or a JSON error.
      combined.cleanup();
    }
  }

  /** Cold-start bootstrap — get soul + recent memories as a formatted context block. */
  async bootstrap(opts: {
    maxTokens?: number;
    currentTask?: string;
    channel?: string;
    surface?: string;
    subjects?: string[];
  } = {}): Promise<BootstrapResult> {
    return this.request("POST", "/BootstrapMemories", {
      agentId: this.agentId,
      maxTokens: opts.maxTokens ?? 4000,
      currentTask: opts.currentTask,
      channel: opts.channel,
      surface: opts.surface,
      subjects: opts.subjects,
    });
  }

  /** Health check. */
  async health(): Promise<{ status: string }> {
    return this.request("GET", "/Health");
  }

  /** What the server takes for an in-place memory update. Asked at the first one and kept until a request gets no
   *  answer. A failed question is not kept. For `memory.update()`. */
  inPlaceUpdate(): Promise<InPlaceUpdate> {
    return this.inPlaceUpdateAnswer ??= this.health().then(inPlaceUpdateOf, () => {
      this.inPlaceUpdateAnswer = undefined;
      return "put-whole";
    });
  }
}

// ─── Memory API ─────────────────────────────────────────────────────────────

function mergeMetadata(existing: string | null | undefined, patch: Record<string, unknown>): string {
  const parsed: unknown = existing == null ? {} : JSON.parse(existing);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("flair-client: metadata must be a JSON object");
  }
  return JSON.stringify({ ...parsed, ...patch });
}

/** The Memory fields the server redacts on a write (flair#2407). */
const REDACTED_MEMORY_FIELDS = ["content", "summary", "trigger"] as const;

/**
 * flair#2467 — the result of a write()/update() whose response reports
 * `redactedValues` above zero. The server replaced credential-shaped text in
 * at least one of `content`, `summary` or `trigger` before storing the row.
 * The response carries `stored`: the post-redaction values of those fields
 * present in the write, captured by the server from the row it staged (a
 * field the redaction did not change keeps the caller's value). The result
 * takes those fields from `stored` and the write signals (`id`, `written`,
 * `redactedValues`, ...) from the same response, and makes no read: a later
 * write to the row cannot change it.
 *
 * A response with the count and no `stored` (a server from before it) or a
 * `stored` with no string `content` gives a result with no `content`,
 * `summary` or `trigger` and `contentWithheld: true`. The caller's input is
 * never substituted for a field the server changed. Without a count the
 * merged result is returned unchanged.
 */
function writeResultAfterRedaction(response: unknown, merged: Record<string, unknown>): Record<string, unknown> {
  const body = response && typeof response === "object" && !Array.isArray(response)
    ? (response as Record<string, unknown>)
    : null;
  const redactedValues = body?.redactedValues;
  if (typeof redactedValues !== "number" || redactedValues <= 0) return merged;
  const result: Record<string, unknown> = { ...merged };
  delete result.stored;
  for (const field of REDACTED_MEMORY_FIELDS) delete result[field];
  const stored = body?.stored;
  const storedText = stored && typeof stored === "object" && !Array.isArray(stored)
    ? (stored as Record<string, unknown>)
    : null;
  if (!storedText || typeof storedText.content !== "string") {
    result.contentWithheld = true;
    return result;
  }
  for (const field of REDACTED_MEMORY_FIELDS) {
    if (typeof storedText[field] === "string") result[field] = storedText[field];
  }
  return result;
}

class MemoryApi {
  constructor(private client: FlairClient) {}

  /**
   * Write a memory. NEVER suppresses the write — the record is always
   * created. `dedup`/`dedupThreshold` are passthrough HINTS forwarded to the
   * server, which runs a conservative (cosine + lexical) near-duplicate check
   * and, when a match is found, attaches a collision signal to the response
   * (`deduplicated`, `matchedId`, `matchConfidence`) instead of dropping the
   * new content. (Historical note: a near-duplicate previously short-circuited
   * this method to return the EXISTING record without writing — that silently
   * dropped distinct-but-similar content, e.g. flair#526. The check now lives
   * server-side in Memory.put()/Memory.post() and never suppresses a write.)
   */
  async write(content: string, opts: {
    id?: string;
    type?: MemoryType;
    /**
     * Retention tier (default standard). permanent — routine maintenance never reaps or age-archives it (an expired validTo archives an eligible row; an acquired expiresAt never reaps it); it never decays; bootstrap considers the bootstrapping agent's own permanent memories before recent rows, subject to scope, expiry/closure and the token budget. persistent — routine maintenance never reaps or age-archives it (an expired validTo archives an eligible row; an acquired expiresAt never reaps it). standard — routine maintenance archives it once its validTo passes or, as a session note, after 30 days. ephemeral — routine maintenance reaps it once its TTL (24h by default) passes. No tier adds a flush, fsync, backup or replica acknowledgement: an explicit delete (owner or admin) or a store failure can end any of them.
     */
    durability?: Durability;
    tags?: string[];
    subject?: string;
    metadata?: Record<string, unknown>;
    /** flair#1940 — the host-object pointer this write CLAIMS as the memory's
     *  source, e.g. `{ host: "openclaw", kind: "run", id: "<run id>" }`. The
     *  server validates it (a closed `host`/`kind` set, the `id` grammar, an
     *  https `url`) and refuses an invalid one with a named error; `write()`
     *  sends `v: 1` only when the caller omits `v`. Forwarded only when
     *  supplied, so a write without it is byte-identical to before. */
    hostSource?: HostSource;
    /** flair#1940 — opt the pointer into the record's own read scope. The
     *  server accepts only `"record"`; omitted leaves the pointer author-only.
     *  Forwarded only when supplied. */
    hostSourceScope?: "record";
    /** flair#1940 — the originating session id, recorded on the memory.
     *  Forwarded only when supplied. */
    sessionId?: string;
    /** Writer-controlled sharing intent. Omit to let the
     *  server apply its durability-keyed default (permanent/persistent →
     *  shared, standard/ephemeral → private) — only forwarded when the
     *  caller explicitly sets it, so omitting this is a no-op change from
     *  today's behavior. */
    visibility?: Visibility;
    /** Ask the server to run its conservative near-duplicate check for this
     *  write and report a collision signal if found. Does NOT suppress the
     *  write either way. Default: false (server still applies its own
     *  default gate — this only requests the signal be computed/reported;
     *  see dedupThreshold to tune it). */
    dedup?: boolean;
    /** Cosine-similarity threshold hint for the server's dedup gate.
     *  Default (server-side): 0.95 */
    dedupThreshold?: number;
    /** Citation-on-write (flair#1147 / #744). IDs of memories that informed
     *  this write. Forwarded only when the caller supplies a non-empty array;
     *  the server credits each id through the same usage ledger as
     *  POST /RecordUsage and strips the field before persisting. */
    usedMemoryIds?: string[];
    /** Optional caller-owned abort signal, forwarded to
     *  `FlairClient.request` so an in-flight write can be cancelled. */
    signal?: AbortSignal;
    /** Require a resolved signing key for this write; refuse without Basic fallback
     *  when none resolves. Cached keys still sign after their files are removed. */
    requireSigningKey?: boolean;
  } = {}): Promise<Memory> {
    const id = opts.id ?? `${this.client.agentId}-${crypto.randomUUID()}`;
    const record: Record<string, unknown> = {
      id,
      agentId: this.client.agentId,
      content,
      type: opts.type ?? "session",
      durability: opts.durability ?? "standard",
      tags: opts.tags ?? [],
      subject: opts.subject,
      createdAt: new Date().toISOString(),
    };
    // Forward visibility ONLY when the caller set it — an unset visibility
    // must reach the server as "absent" (not e.g. defaulted client-side) so
    // the server's durability-keyed default (Memory.post/put) is the one
    // source of truth for the default, never duplicated here.
    if (opts.visibility !== undefined) record.visibility = opts.visibility;
    if (opts.metadata !== undefined) record.metadata = JSON.stringify(opts.metadata);
    // flair#1940 — the host pointer, its write-time scope opt-in, and the
    // session id, each forwarded only when supplied. `v: 1` is the default
    // only when the caller omits `v`; nothing else is defaulted.
    if (opts.hostSource !== undefined) record.hostSource = { v: 1, ...opts.hostSource };
    if (opts.hostSourceScope !== undefined) record.hostSourceScope = opts.hostSourceScope;
    if (opts.sessionId !== undefined) record.sessionId = opts.sessionId;
    // Passthrough hints — the server strips these before persisting; they are
    // never stored on the record itself.
    if (opts.dedup !== undefined) record.dedup = opts.dedup;
    if (opts.dedupThreshold !== undefined) record.dedupThreshold = opts.dedupThreshold;
    // flair#1147: citation-on-write passthrough — only when supplied, so an
    // omitted list is byte-identical to a pre-#1147 write.
    if (Array.isArray(opts.usedMemoryIds) && opts.usedMemoryIds.length > 0) {
      record.usedMemoryIds = opts.usedMemoryIds;
    }
    // flair#718 authorship-provenance: forward this process's claimed client
    // label (config.claimedClient / FLAIR_CLIENT env) only when set — the
    // server folds it into provenance.claimed.client and strips it from the
    // row (resources/Memory.ts). Absent = omitted, zero behavior change.
    if (this.client.claimedClient) record.claimedClient = this.client.claimedClient;

    const response = await this.client.request<Record<string, unknown>>("PUT", `/Memory/${encodeRecordId(id)}`, record, {
      signal: opts.signal,
      requireSigningKey: opts.requireSigningKey,
    });
    // Merge the server response (deduplicated/matchedId/matchConfidence/
    // written, plus any echoed fields) over the locally-constructed record —
    // the write always happens, so `record` always reflects what was sent,
    // and the server's signal fields (if any) always come through. When the
    // response reports redaction, the text fields come from its `stored`
    // (flair#2467, writeResultAfterRedaction).
    return writeResultAfterRedaction(response, { ...record, ...(response ?? {}) }) as unknown as Memory;
  }

  /**
   * Update an existing memory by id. Dedup-BYPASSED (this IS the intentional
   * overwrite/version path, not an ambiguous new write) — always writes.
   * Auth: the caller must own the memory (enforced server-side by the SAME
   * ownership check Memory.put()/Memory.post() already run — no parallel
   * check here).
   *
   * Default (`preserveHistory` unset/false): same-id overwrite. The server is
   * asked once how it takes one ({@link FlairClient.inPlaceUpdate}). An ordinary
   * memory gets a PATCH of the fields this call names, so a change that another
   * client made to any other field stays (flair#3524). A skill, an update with a
   * host pointer, and a server without that PATCH get a full-record PUT: it
   * replaces the record, so the new content is merged into the record read here,
   * without its embedding, which the server computes again.
   *
   * The result is the record as read, with the fields sent. After a PATCH it has
   * no `visibility` and no `updatedAt`: neither was read back.
   *
   * `opts.preserveHistory: true`: write a NEW id with `supersedes: id`; the
   * server closes the old record's `validTo` afterward, write-new BEFORE
   * close-old (safe failure = two active records, never a lost write). If the
   * old record is owned by a DIFFERENT agent, the server requires a "write"
   * MemoryGrant from that owner — otherwise it denies the request (cross-agent
   * write).
   *
   * flair#2482: ordinary, non-skill, same-ID updates without `hostSource`
   * preserve the stored pointer row.
   */
  async update(id: string, content: string, opts: {
    preserveHistory?: boolean;
    usedMemoryIds?: string[];
    metadata?: Record<string, unknown>;
    /** flair#2482 — the host pointer this update CLAIMS as the memory's source.
     *  Forwarded only when supplied; see {@link MemoryApi.write} for the shape. */
    hostSource?: HostSource;
    /** flair#2482 — opt the pointer into the record's read scope; forwarded only
     *  when supplied. */
    hostSourceScope?: "record";
  } = {}): Promise<Memory> {
    const existing = await this.get(id);
    if (!existing) {
      throw new FlairError("PUT", `/Memory/${encodeRecordId(id)}`, 404, `memory ${id} not found`);
    }
    // The server sets the result of its content check; no write sends it.
    delete (existing as { _safetyFlags?: unknown })._safetyFlags;
    const metadata = opts.metadata === undefined ? existing.metadata : mergeMetadata(existing.metadata, opts.metadata);
    // flair#2482 — drop read-projected pointer fields; forward hostSource and
    // hostSourceScope only when supplied.
    const applyPointerFields = (record: Record<string, unknown>): void => {
      delete record.hostSource;
      delete record.hostSourceScope;
      delete record.hostSourceVisibility;
      if (opts.hostSource !== undefined) record.hostSource = { v: 1, ...opts.hostSource };
      if (opts.hostSourceScope !== undefined) record.hostSourceScope = opts.hostSourceScope;
    };

    if (opts.preserveHistory) {
      const newId = `${this.client.agentId}-${crypto.randomUUID()}`;
      const record: Record<string, unknown> = {
        ...existing,
        ...(metadata !== undefined ? { metadata } : {}),
        id: newId,
        content,
        supersedes: id,
        createdAt: new Date().toISOString(),
      };
      delete record.updatedAt;
      delete record.embedding;
      delete record.embeddingModel;
      delete record.validFrom;
      delete record.validTo;
      delete record.archivedAt;
      delete record.deduped;
      // flair#3397 — the server sets these on its own paths and refuses a new
      // record that carries them.
      for (const field of MEMORY_AUTHORITY_FIELDS) delete record[field];
      // flair#1189 — retrievalCount and lastRetrieved are RECORD-scoped, not
      // lineage-scoped: a brand-new successor record has no retrieval history of
      // its OWN, so it must start with none. Inheriting them from the superseded
      // record via the `...existing` spread produced a successor whose
      // lastRetrieved PREDATED its own createdAt ("retrieved before it existed"),
      // silently corrupting any recency/usage-based ranking that reads these
      // fields. Reset both here, at succession construction. Usage/citation-
      // ledger counters (usageCount, the #1147 citation ledger) are a SEPARATE,
      // arguably lineage-scoped question and are deliberately left untouched.
      record.retrievalCount = 0;
      delete record.lastRetrieved;
      // flair#718 authorship-provenance — see write()'s identical comment above.
      if (this.client.claimedClient) record.claimedClient = this.client.claimedClient;
      if (Array.isArray(opts.usedMemoryIds) && opts.usedMemoryIds.length > 0) {
        record.usedMemoryIds = opts.usedMemoryIds;
      }
      applyPointerFields(record);
      // An HTTP POST /Memory reaches Memory.post() (resources/Memory.ts), but
      // this client writes through PUT: the supersede-link write goes through
      // the same PUT-with-explicit-(new)-id path as a normal create; the
      // server's Memory.put() validates/authorizes `supersedes`, writes this
      // new record, then closes the old one transactionally (write-new
      // BEFORE close-old — see resources/Memory.ts's closeSupersededIfNeeded).
      // `supersedes` being set also makes the server bypass the dedup gate
      // for this write (it's an intentional version link, not an ambiguous
      // new write).
      const response = await this.client.request<Record<string, unknown>>("PUT", `/Memory/${encodeRecordId(newId)}`, record);
      return writeResultAfterRedaction(response, { ...record, ...(response ?? {}) }) as unknown as Memory;
    }

    const sent: Record<string, unknown> = { content };
    if (opts.metadata !== undefined) sent.metadata = metadata;
    // flair#718 authorship-provenance — see write()'s identical comment above.
    if (this.client.claimedClient) sent.claimedClient = this.client.claimedClient;
    if (Array.isArray(opts.usedMemoryIds) && opts.usedMemoryIds.length > 0) {
      sent.usedMemoryIds = opts.usedMemoryIds;
    }
    const merged: Record<string, unknown> = { ...existing, ...sent };
    delete merged.embedding;
    delete merged.embeddingModel;
    delete merged.deduped;
    delete merged.updatedAt;
    applyPointerFields(merged);
    const how = await this.client.inPlaceUpdate();
    const skill = existing.tags?.includes("skill");
    const patches = how === "patch" && !skill && opts.hostSource === undefined && opts.hostSourceScope === undefined;
    // An ordinary memory that supersedes another names its visibility also in a PUT, so that the server checks it
    // instead of filling it in.
    if (patches || (how !== "put-whole" && (skill || !merged.supersedes))) delete merged.visibility;
    if (!patches) merged.updatedAt = new Date().toISOString();
    const response = await this.client.request<Record<string, unknown>>(patches ? "PATCH" : "PUT", `/Memory/${encodeRecordId(id)}`, patches ? sent : merged);
    return writeResultAfterRedaction(response, { ...merged, id, written: true, ...(response ?? {}) }) as unknown as Memory;
  }

  /** Search memories by meaning. Optionally filter to facts valid at a specific point in time. */
  async search(query: string, opts: { limit?: number; minScore?: number; scoring?: "composite" | "raw"; asOf?: string } = {}): Promise<SearchResult[]> {
    const result = await this.client.request<{ results?: unknown[] }>(
      "POST", "/SemanticSearch",
      { agentId: this.client.agentId, q: query, limit: opts.limit ?? 5, scoring: opts.scoring, asOf: opts.asOf },
    );
    const minScore = opts.minScore ?? 0;
    return (result.results ?? [])
      .map((r: any) => ({
        id: r.id ?? r.memory?.id ?? "",
        content: r.content ?? r.memory?.content ?? "",
        score: r._score ?? r.score ?? r.similarity ?? 0,
        type: r.type ?? r.memory?.type,
        durability: r.durability ?? r.memory?.durability,
        tags: r.tags ?? r.memory?.tags,
        createdAt: r.createdAt ?? r.memory?.createdAt,
        // flair#1940 — carry the author, the joined host pointer (or
        // "withheld") and the session id through the projection.
        author: r.agentId ?? r.memory?.agentId,
        hostSource: r.hostSource ?? r.memory?.hostSource,
        sessionId: r.sessionId ?? r.memory?.sessionId,
        provenance: r.provenance ?? r.memory?.provenance,
      }))
      .filter((r) => r.score >= minScore);
  }

  /** Get a memory by ID. */
  async get(id: string): Promise<Memory | null> {
    try { return await this.client.request("GET", `/Memory/${encodeRecordId(id)}`); }
    catch (e) {
      if (e instanceof FlairError && e.status === 404) return null;
      throw e;
    }
  }

  /**
   * List recent memories. All filters combine with AND.
   *
   * Reads go through the supported Harper REST collection GET
   * (`GET /Memory?agentId=…`) — the same shape `SoulApi.list()` and the CLI's
   * `flair memory list` use. The previous `POST /Memory/search_by_conditions`
   * shape was never a REST route: Harper's dispatcher maps every POST to
   * `resource.post()` and has no URL-suffix routing, so it answered 405.
   *
   * The server applies the caller's read scope. The remaining filters
   * (subject, tags, type, durability), `order`, and `limit` are applied
   * client-side after retrieval. `type` has to be — it is an undeclared,
   * non-queryable Memory column (see schemas/memory.graphql), so it can never
   * be a server-side condition.
   */
  async list(opts: {
    tags?: string[];
    limit?: number;
    type?: MemoryType;
    durability?: Durability;
    /** Filter by subject (entity the memory is about). */
    subject?: string;
    /** Chronological ordering applied client-side after retrieval. */
    order?: "createdAt-asc" | "createdAt-desc";
  } = {}): Promise<Memory[]> {
    const params = new URLSearchParams({ agentId: this.client.agentId });
    const result = await this.client.request<unknown>("GET", `/Memory?${params}`);
    // Harper returns a plain array; tolerate a { results: [...] } wrapper too.
    const rows: Memory[] = Array.isArray(result) ? result : ((result as { results?: Memory[] })?.results ?? []);

    const memories = rows.filter((memory) => {
      // The server admits own and other agents' non-private records; this
      // listing additionally restricts results to the configured owner (the
      // old explicit agentId condition had the same effect).
      if (memory.agentId !== this.client.agentId) return false;
      if (opts.subject !== undefined && memory.subject !== opts.subject) return false;
      if (opts.type !== undefined && memory.type !== opts.type) return false;
      if (opts.durability !== undefined && memory.durability !== opts.durability) return false;
      for (const tag of opts.tags ?? []) {
        if (!Array.isArray(memory.tags) || !memory.tags.includes(tag)) return false;
      }
      return true;
    });

    if (opts.order) {
      const dir = opts.order === "createdAt-desc" ? -1 : 1;
      memories.sort((a, b) => dir * (a.createdAt > b.createdAt ? 1 : a.createdAt < b.createdAt ? -1 : 0));
    }
    // Applied after filtering/ordering so the window reflects the final set.
    if (opts.limit && opts.limit > 0) memories.splice(opts.limit);

    return memories;
  }

  /** Delete a memory. */
  async delete(id: string): Promise<void> {
    await this.client.request("DELETE", `/Memory/${encodeRecordId(id)}`);
  }
}

// ─── Relationship API ───────────────────────────────────────────────────────

/**
 * Canonical, per-owner, deterministic Relationship id (relationship-write-path,
 * K&S-approved refinement) — `base64url(SHA-256(lowercased agentId+subject+
 * predicate+object))`, truncated to the first 16 bytes (22 base64url chars,
 * 128-bit collision resistance). A REAL cryptographic hash on purpose
 * (`crypto.createHash('sha256')`, NOT `Bun.hash` or any weak/platform-specific
 * hash) — Sherlock: blocks intentional collision attacks; Kern: portable if
 * flair ever runs on another runtime.
 *
 * Hashes ONLY the triple-identity fields (agentId + subject + predicate +
 * object) — deliberately EXCLUDES confidence/validFrom/validTo/source, so
 * re-asserting the SAME triple with different mutable fields always maps to
 * the SAME id. Because Relationship.put() is a PUT-by-primary-key (Harper
 * table semantics — see resources/Relationship.ts), writing to that same id
 * again is a natural upsert: mutable fields update, the id stays stable, no
 * pre-insert query and no race. Fields are joined with a NUL separator before
 * hashing (not naive string concatenation) so e.g. agentId="a"+subject="bc"
 * can never hash identically to agentId="ab"+subject="c" — free-text
 * subject/predicate/object have no natural delimiter of their own.
 *
 * `agentId` is folded into the hash so the canonical id is PER-OWNER — two
 * different agents asserting the identical (subject, predicate, object)
 * triple get two different ids, never a cross-agent collision/overwrite (the
 * write path also stamps `agentId` from the server-verified auth verdict,
 * never the body — see resources/Relationship.ts's put() — so even a
 * maliciously-crafted URL id can't make a foreign agent's row visible to the
 * wrong owner; it can only self-collide with the calling agent's own rows).
 *
 * Exported (not just used internally by RelationshipApi.write()) so the CLI's
 * mirrored implementation (src/cli.ts's `relationship add` command, which
 * cannot import this workspace package into the published `@tpsdev-ai/flair`
 * CLI bundle — same reasoning as its Memory-id-generation mirroring) can be
 * cross-checked against this one in tests, and so any other integration
 * package can compute the same id a relationship will land at without a
 * round-trip.
 */
export function canonicalRelationshipId(agentId: string, subject: string, predicate: string, object: string): string {
  const material = [agentId, subject, predicate, object].join("\u0000").toLowerCase();
  return createHash("sha256").update(material, "utf8").digest().subarray(0, 16).toString("base64url");
}

/**
 * The one encoder for a record id used as the single dynamic path segment of a
 * `/Memory/<id>` or `/Relationship/<id>` request (flair#1970). Percent-encoding
 * makes an id with reserved URL characters (`#`, `?`, `/`, `%`, space, …) reach
 * the server as ONE path segment that decodes back to the id, so it addresses
 * exactly that record.
 *
 * REFUSES an id that is exactly `.` or `..`: percent-encoding leaves those
 * unchanged, and URL normalization collapses `/Memory/.` to `/Memory/` and
 * `/Memory/..` to `/`, so the sent path would not be the id (nor the signed
 * path). Such an id cannot address its record, so it is an error, not a
 * request. Exported so every in-repo caller that builds the same path can share
 * one rule.
 */
export function encodeRecordId(id: string): string {
  if (id === "." || id === "..") {
    throw new Error(
      `record id ${JSON.stringify(id)} is a URL path dot-segment ("." or ".."); ` +
        `it cannot be addressed as one path segment of /Memory/<id> or /Relationship/<id>. Use a different id.`,
    );
  }
  return encodeURIComponent(id);
}

class RelationshipApi {
  constructor(private client: FlairClient) {}

  /**
   * Assert (write) a relationship triple: "record that <subject> <predicate>
   * <object>". Always writes to the canonical id (canonicalRelationshipId
   * above), so:
   *
   *   (a) Re-asserting the SAME triple (same subject/predicate/object, same
   *       agentId) UPSERTS the existing row — mutable fields (confidence,
   *       validFrom/validTo, source) update, the id and createdAt-derived
   *       identity stay stable. No duplicate rows from re-assertion.
   *   (b) A CONTRADICTING triple with the same subject/predicate/object but a
   *       different `validTo` OVERWRITES the prior row's validTo too (the
   *       old value is lost) — acceptable: the graph wants the CURRENT state
   *       of a relationship, not a full history chain (Memory's
   *       supersedes-chain is overkill here).
   *   (c) A DIFFERENT predicate (e.g. "nathan manages flair" superseded by
   *       "nathan advises flair") hashes to a DIFFERENT id — a NEW row, and
   *       the OLD triple is NOT auto-closed. To contradict a prior
   *       relationship under a different predicate, set its `validTo` (via a
   *       second write with the OLD subject/predicate/object) or delete it,
   *       THEN write the new one.
   *
   * Never suppresses the write (same invariant as MemoryApi.write() — see
   * flair#526's history for why "found something similar, don't write" is
   * the wrong default): dedup here is pure upsert-by-canonical-id, not a
   * near-duplicate signal.
   */
  async write(input: {
    subject: string;
    predicate: string;
    object: string;
    /** 0.0–1.0, how certain (1.0 = explicitly stated). Server default: 1.0. */
    confidence?: number;
    /** ISO timestamp — when this relationship became true. Server default: now. */
    validFrom?: string;
    /** ISO timestamp — when it ended. Leave unset for an active relationship;
     *  set it on a prior write to close out a relationship you're contradicting. */
    validTo?: string;
    /** Where this was learned (memory ID, conversation, etc.). */
    source?: string;
  }): Promise<Relationship> {
    const id = canonicalRelationshipId(this.client.agentId, input.subject, input.predicate, input.object);
    const record: Record<string, unknown> = {
      id,
      subject: input.subject,
      predicate: input.predicate,
      object: input.object,
    };
    if (input.confidence !== undefined) record.confidence = input.confidence;
    if (input.validFrom !== undefined) record.validFrom = input.validFrom;
    if (input.validTo !== undefined) record.validTo = input.validTo;
    if (input.source !== undefined) record.source = input.source;

    const response = await this.client.request<Record<string, unknown>>("PUT", `/Relationship/${encodeRecordId(id)}`, record);
    return { ...record, id, agentId: this.client.agentId, ...(response ?? {}) } as unknown as Relationship;
  }

  /** Get a relationship by canonical id (or any id, e.g. one openclaw wrote
   *  under its own convention). Returns null on 404 (not found / not yours). */
  async get(id: string): Promise<Relationship | null> {
    try { return await this.client.request("GET", `/Relationship/${encodeRecordId(id)}`); }
    catch (e) {
      if (e instanceof FlairError && e.status === 404) return null;
      throw e;
    }
  }

  /** Delete a relationship by id. */
  async delete(id: string): Promise<void> {
    await this.client.request("DELETE", `/Relationship/${encodeRecordId(id)}`);
  }
}

// ─── Soul API ───────────────────────────────────────────────────────────────

class SoulApi {
  constructor(private client: FlairClient) {}

  /** Set a soul entry (key-value personality/values). */
  async set(key: string, value: string): Promise<SoulEntry> {
    const id = `${this.client.agentId}:${key}`;
    return this.client.request("PUT", `/Soul/${encodeURIComponent(id)}`, {
      id,
      agentId: this.client.agentId,
      key,
      value,
      createdAt: new Date().toISOString(),
    });
  }

  /** Get a soul entry. */
  async get(key: string): Promise<SoulEntry | null> {
    const id = `${this.client.agentId}:${key}`;
    try { return await this.client.request("GET", `/Soul/${encodeURIComponent(id)}`); }
    catch (e) {
      if (e instanceof FlairError && e.status === 404) return null;
      throw e;
    }
  }

  /** List all soul entries. */
  async list(): Promise<SoulEntry[]> {
    const params = new URLSearchParams({ agentId: this.client.agentId });
    return this.client.request("GET", `/Soul?${params}`);
  }
}

// ─── Team directory API (flair#2141 S3a) ────────────────────────────────────

class TeamDirectoryApi {
  constructor(private client: FlairClient) {}

  async list(opts: { id?: string; name?: string; cursor?: string; limit?: number } = {}): Promise<TeamDirectoryResult> {
    const params = new URLSearchParams();
    if (opts.id) params.set("id", opts.id);
    if (opts.name) params.set("name", opts.name);
    if (opts.cursor) params.set("cursor", opts.cursor);
    if (opts.limit !== undefined) params.set("limit", String(opts.limit));
    const qs = params.toString();
    return this.client.request("GET", `/TeamDirectory${qs ? `?${qs}` : ""}`);
  }
}

// ─── Error ──────────────────────────────────────────────────────────────────

/** A compact description of what a key lookup found, for a refusal message.
 *  Names only key-file paths, never credentials. */
function describeKeyLookup(state: KeyLookupState | undefined): string {
  if (!state) return "no signing key was looked up for this request";
  if (!isValidAgentId(state.agentId)) return invalidAgentIdMessage(state.agentId);
  if (state.resolvedPath) return `the key resolved at ${state.resolvedPath} could not be loaded`;
  if (state.candidates.length === 0) return "no candidate key path could be resolved for this home";
  return `checked ${state.candidates.map((c) => `${c.path} (${c.exists ? "found" : "missing"})`).join(", ")}`;
}

/** A signing requirement or key-load refusal, raised before sending a request. */
export class MissingSigningKeyError extends Error {
  constructor(
    public readonly agentId: string,
    public readonly detail: string,
  ) {
    super(
      `flair-client: refusing a request that requires the agent's Ed25519 signing key: no key is available for agent '${agentId}' (${detail}); ` +
        "admin Basic credentials are not a signing identity",
    );
    this.name = "MissingSigningKeyError";
  }
}

/** Added to the 409 of a PUT or PATCH of a memory that changed meanwhile. That answer does not say whether a part is
 *  stored, so this does not either. */
export const MEMORY_CHANGED_MESSAGE = "The memory changed during this write. Read it again before you repeat the write.";

export class FlairError extends Error {
  constructor(
    public readonly method: string,
    public readonly path: string,
    public readonly status: number,
    public readonly body: string,
    /** Key-file lookup at the request that failed — named on 401/403 (flair#1271). */
    public readonly keyLookup?: KeyLookupState,
  ) {
    const changed = status === 409 && (method === "PUT" || method === "PATCH") && path.startsWith("/Memory/") && body.includes('"stored_row_changed"');
    super(`Flair ${method} ${path} → ${status}: ${changed ? `${MEMORY_CHANGED_MESSAGE} ` : ""}${body}`);
    this.name = "FlairError";
  }
}
